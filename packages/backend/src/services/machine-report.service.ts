/**
 * Stores a machine's scan report.
 *
 * Two writes. The `MachineFile` rows are the evidence: what a scan found, per
 * machine and per root. `lastSyncedAt` / `syncedHash` on the destination are a
 * rollup for surfaces that only ask whether anything landed. Anything finer is
 * computed from the evidence at read time and never stored as a status, since a
 * stored status outlives its evidence.
 *
 * A report is a scan of disk, not a log of what a writer did, so a `MISSING`
 * row is news rather than an error to swallow.
 */
import type {
  ContextPayloadKind,
  MachineFileState,
  MachineSkillOwner,
  Prisma,
  PrismaClient,
} from '@prisma/client';

import { editionPeople } from '@/services/edition-people';

/**
 * Where the CLI wrote skills and documents, relative to an agent root. Installed
 * CLIs still post a receipt whose reports name these roots.
 */
const SKILLS_DIR = '.claude/skills';
const DOCUMENT_DIR = '.claude/docs';

/** One line of a report, already validated at the route boundary. */
export interface ReportedFile {
  kind: ContextPayloadKind;
  agent: string;
  dir: string;
  /** Root-relative - `<slug>/SKILL.md` or `<slug>.md`. */
  file: string;
  sha256: string | null;
  state: MachineFileState;
}

/** One skill on the machine, whoever put it there. */
export interface ReportedSkill {
  name: string;
  owner: MachineSkillOwner;
  tokens: number;
  undiscoverable: boolean;
}

/**
 * What this machine charges every turn, and who put it there.
 *
 * The tallies are the machine's own count and are not re-derived from `skills`,
 * which is capped at the route boundary; a truncated list must not become a
 * smaller inventory.
 */
interface ReportedBudget {
  tokens: number;
  unmeasuredLines: number;
  skillsIndexed: number;
  skillsManaged: number;
  skillsOtherTool: number;
  skillsUnowned: number;
  skillsUndiscoverable: number;
  skills: ReportedSkill[];
}

interface MachineReport {
  machineKey: string;
  hostname: string;
  os: string;
  osVersion?: string | null;
  cliVersion?: string | null;
  bundleHash?: string | null;
  files: ReportedFile[];
  /**
   * **Absent means *this CLI cannot measure a budget*, never *this machine
   * costs nothing*.** Every budget column is left exactly as it was, so the last
   * good measurement stands with its own `budgetReportedAt` beside it and a
   * reader can see it is three weeks old.
   *
   * **`undefined` and an empty budget are different values and must stay
   * different all the way down.** Folding them is how every not-yet-upgraded
   * laptop renders as carrying zero unowned skills - the most flattering
   * possible lie, and the one nobody would think to check.
   */
  budget?: ReportedBudget;
}

interface RecordedReport {
  machineId: string;
  /** How many file rows this report left behind. */
  files: number;
  /** How many destinations the rollup touched. */
  destinationsStamped: number;
  /**
   * How many skill rows the inventory left behind, or `null` when the report
   * carried no budget at all - which is not the same as `0`, and the CLI echoes
   * the difference back to `harbor doctor`.
   */
  skills: number | null;
}

/**
 * The root-relative name a destination's stored path reduces to.
 *
 * A destination row holds one path (`.claude/skills/design/SKILL.md`) while the
 * file lands in every agent root the machine has. A report line carries the part
 * after the root, so this strips the prefix rather than matching. Both prefixes
 * are the server's own constants, imported so there is one copy of each path.
 *
 * Returns `null` for a path in neither directory (a repo-scoped document, say),
 * which no home scan can report on; a `null` never matches.
 */
export function rootRelativePath(
  kind: ContextPayloadKind,
  path: string
): string | null {
  const prefix = `${kind === 'SKILL' ? SKILLS_DIR : DOCUMENT_DIR}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/**
 * **Only `OURS` stamps a receipt, and that is the point of having four
 * states.** `FORKED` means the bytes on disk are a human's, `MISSING` means they
 * are gone, and `UNVERIFIABLE` means we cannot tell. Stamping `lastSyncedAt` on
 * any of the three would print the word *delivered* over a file that is not
 * ours, not there, or not knowable.
 */
const DELIVERED: MachineFileState = 'OURS';

/**
 * The columns a report's budget block sets, or NOTHING at all.
 *
 * The empty object is the entire `undefined ≠ []` rule, expressed where it
 * cannot be forgotten. A report with no budget must not write `null` over a
 * stored measurement: a CLI that sends no budget has no opinion about this
 * machine's budget, and overwriting one with silence is a claim it never made.
 * Returning `{}` leaves every column standing; returning zeroes would not.
 */
function budgetColumns(
  budget: ReportedBudget | undefined,
  now: Date
): Partial<
  Pick<
    Prisma.MachineUncheckedCreateInput,
    | 'budgetTokens'
    | 'budgetUnmeasured'
    | 'skillsIndexed'
    | 'skillsManaged'
    | 'skillsOtherTool'
    | 'skillsUnowned'
    | 'skillsUndiscoverable'
    | 'budgetReportedAt'
  >
> {
  if (budget === undefined) return {};
  return {
    budgetTokens: budget.tokens,
    budgetUnmeasured: budget.unmeasuredLines,
    skillsIndexed: budget.skillsIndexed,
    skillsManaged: budget.skillsManaged,
    skillsOtherTool: budget.skillsOtherTool,
    skillsUnowned: budget.skillsUnowned,
    skillsUndiscoverable: budget.skillsUndiscoverable,
    budgetReportedAt: now,
  };
}

/**
 * **The unique index would reject a duplicate and take the inventory with
 * it.** `(machineId, name, owner)` is unique and the CLI already collapses the
 * copies of one skill, so a duplicate arriving here is a client bug - one that
 * must not cost this machine its whole budget. Last write wins.
 */
function dedupeSkills(skills: ReportedSkill[]): ReportedSkill[] {
  const byKey = new Map<string, ReportedSkill>();
  for (const skill of skills)
    byKey.set(`${skill.name}\u0000${skill.owner}`, skill);
  return Array.from(byKey.values());
}

/**
 * Record one machine's scan.
 *
 * The file set is replaced, never merged, so a file that stops being reported
 * stops showing as present: `deleteMany` + `createMany` inside the transaction.
 * `lastSeenAt` is stamped from the server's clock, not the report's, so a wrong
 * laptop clock cannot make a machine look permanently fresh or stale.
 *
 * Two reports from one machine can interleave (the upsert sits outside the
 * replace). Both are scans of the same disk moments apart, so the worst case is
 * one equally true scan winning, and no lock is taken.
 */
export async function recordMachineReport(
  prisma: PrismaClient,
  workspaceId: string,
  userId: string,
  report: MachineReport
): Promise<RecordedReport> {
  const now = new Date();

  const machine = await prisma.machine.upsert({
    where: {
      workspaceId_userId_machineKey: {
        workspaceId,
        userId,
        machineKey: report.machineKey,
      },
    },
    create: {
      workspaceId,
      userId,
      machineKey: report.machineKey,
      hostname: report.hostname,
      os: report.os,
      osVersion: report.osVersion ?? null,
      cliVersion: report.cliVersion ?? null,
      lastBundleHash: report.bundleHash ?? null,
      lastSeenAt: now,
      // Stamped here rather than left to the column default, so the answer
      // below can tell this report's create from an existing row's update.
      createdAt: now,
      ...budgetColumns(report.budget, now),
    },
    update: {
      // Every one of these changes on its own - an OS updates, the CLI updates,
      // a laptop is renamed - so every one is re-read from the report rather
      // than frozen at whatever was true the day this row was created.
      hostname: report.hostname,
      os: report.os,
      osVersion: report.osVersion ?? null,
      cliVersion: report.cliVersion ?? null,
      lastBundleHash: report.bundleHash ?? null,
      lastSeenAt: now,
      // Spread LAST and empty when the report carried no budget, so a CLI
      // that cannot measure leaves the previous measurement standing.
      ...budgetColumns(report.budget, now),
    },
    select: { id: true, createdAt: true },
  });

  const rows: Prisma.MachineFileCreateManyInput[] = dedupeFiles(
    report.files
  ).map((file) => ({
    machineId: machine.id,
    kind: file.kind,
    agent: file.agent,
    dir: file.dir,
    file: file.file,
    sha256: file.sha256,
    state: file.state,
    reportedAt: now,
  }));

  /**
   * The inventory is REPLACED, and only when one arrived. A skill that
   * stops being reported is gone from that laptop, so an upsert-only writer
   * would leave its last sighting standing forever - the same defect the file
   * rows are replaced to avoid. But a report with NO budget deletes nothing:
   * *we could not measure* must not read as *the machine has no skills*.
   */
  const skillRows: Prisma.MachineSkillCreateManyInput[] =
    report.budget === undefined
      ? []
      : dedupeSkills(report.budget.skills).map((skill) => ({
          machineId: machine.id,
          name: skill.name,
          owner: skill.owner,
          tokens: skill.tokens,
          undiscoverable: skill.undiscoverable,
          reportedAt: now,
        }));

  await prisma.$transaction([
    prisma.machineFile.deleteMany({ where: { machineId: machine.id } }),
    ...(rows.length ? [prisma.machineFile.createMany({ data: rows })] : []),
    ...(report.budget === undefined
      ? []
      : [
          prisma.machineSkill.deleteMany({ where: { machineId: machine.id } }),
          ...(skillRows.length
            ? [prisma.machineSkill.createMany({ data: skillRows })]
            : []),
        ]),
  ]);

  const destinationsStamped = await stampDestinations(
    prisma,
    workspaceId,
    userId,
    report.files,
    now
  );

  return {
    machineId: machine.id,
    files: rows.length,
    destinationsStamped,
    // `null` rather than `0` - see `RecordedReport.skills`.
    skills: report.budget === undefined ? null : skillRows.length,
  };
}

/**
 * **The unique index would reject a duplicate and take the whole report with
 * it.** `(machineId, kind, agent, file)` is unique, and a malformed or replayed
 * payload that names one file twice is a client bug - one that must not cost
 * this machine its entire receipt. Last write wins, which matches the scan's own
 * ordering: later roots are scanned later.
 */
function dedupeFiles(files: ReportedFile[]): ReportedFile[] {
  const byKey = new Map<string, ReportedFile>();
  for (const file of files) {
    byKey.set(`${file.kind}:${file.agent}:${file.file}`, file);
  }
  return Array.from(byKey.values());
}

/**
 * Roll the evidence up onto the destinations this person's env bundle came from.
 *
 * Scoped to this user's people-addressed destinations only. A `REPO` destination
 * lands in a checkout that no home scan can see, and a `SPACE_PEOPLE` row covers
 * several people, so the rollup only answers "has anybody's machine reported
 * holding this?"; the `MachineFile` rows hold the finer facts.
 *
 * `lastError` is not touched: a fork is drift, not a failure, and must not put a
 * red badge on an outcome where the user's own edit is being respected.
 */
async function stampDestinations(
  prisma: PrismaClient,
  workspaceId: string,
  userId: string,
  files: ReportedFile[],
  now: Date
): Promise<number> {
  const delivered = new Map<string, string | null>();
  for (const file of files) {
    if (file.state !== DELIVERED) continue;
    delivered.set(`${file.kind}:${file.file}`, file.sha256);
  }
  if (delivered.size === 0) return 0;

  const spaceIds = await editionPeople().readableSpaceIds(userId, {
    workspaceId,
  });

  const peopleWhere = {
    workspaceId,
    OR: [
      { kind: 'WORKSPACE_PEOPLE' as const },
      ...(spaceIds.length
        ? [{ kind: 'SPACE_PEOPLE' as const, spaceId: { in: spaceIds } }]
        : []),
    ],
  };

  const documentRows = await prisma.documentDestination.findMany({
    where: peopleWhere,
    select: { id: true, path: true },
  });

  const updates: Prisma.PrismaPromise<unknown>[] = [];
  let stamped = 0;

  for (const row of documentRows) {
    const relative = rootRelativePath('DOCUMENT', row.path);
    if (relative === null || !delivered.has(`DOCUMENT:${relative}`)) continue;
    stamped += 1;
    updates.push(
      prisma.documentDestination.update({
        where: { id: row.id },
        data: {
          lastSyncedAt: now,
          syncedHash: delivered.get(`DOCUMENT:${relative}`) ?? null,
        },
      })
    );
  }

  if (updates.length) await prisma.$transaction(updates);
  return stamped;
}
