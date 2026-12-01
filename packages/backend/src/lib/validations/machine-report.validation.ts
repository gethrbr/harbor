/**
 * The shape a machine's delivery receipt has to arrive in.
 *
 * See `services/machine-report.service.ts`.
 *
 * The caps are the point of this file, not the types. This endpoint is
 * posted to by every machine after every sync, and the payload is a list whose
 * length is decided on the client. Unbounded, one laptop with a pathological
 * `~/.claude/skills` writes as many rows as it likes into a table the map reads.
 *
 * No file contents, and there is no field for them. Paths, digests and
 * counts prove *unchanged*, which is the entire question - and the bytes are
 * ours already, because we wrote them.
 *
 * The `budget` block is held to the same rule and is capped
 * separately. It carries names, owners, token estimates and tallies for every
 * skill on the machine - including the ones nobody manages, which is the point
 * and no field on it could carry a byte of any of them.
 */
import { z } from 'zod';

/**
 * Closed, and a fifth state is a 400 rather than a stored string. A state
 * the map has no rendering for would land as a row that draws as nothing, which
 * is a failure that once cost a session: *a
 * write that succeeds and renders as nothing is worse than a refusal*. The CLI
 * and the server ship together, so a new state is a coordinated change and the
 * loud failure is the correct one.
 */
const stateEnum = z.enum(['ours', 'forked', 'missing', 'unverifiable']);

/**
 * An open string, matching `MachineFile.agent`. `providers/surfaces.ts`
 * is built so adding Cursor or Gemini CLI costs one line; validating against a
 * closed list here would make it one line plus a backend release, and a report
 * from a newer CLI would be rejected wholesale for naming a root this server has
 * never heard of. A root we cannot name is still a root we can record.
 */
const agentSchema = z.string().trim().min(1).max(40);

const reportedFileSchema = z.object({
  kind: z.enum(['SKILL', 'DOCUMENT']),
  agent: agentSchema,
  dir: z.string().trim().min(1).max(1024),
  file: z.string().trim().min(1).max(512),
  // Lowercase hex sha256, or `null` for a file the scan could not find.
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'Not a sha256 digest')
    .nullable(),
  state: stateEnum,
});

/**
 * 1000 files, and the number is not arbitrary. A machine with every agent
 * root populated carries one directory per connected skill plus one file per
 * document; the largest workspace on record is two orders of magnitude below
 * this. A report that exceeds it is a bug on the client, and the 400 says so
 * rather than the table absorbing it.
 */
const MAX_FILES = 1000;

/**
 * The CLI's own vocabulary, translated at the controller. `Owner` in
 * `context-budget.ts` is `harbor | other-tool | nobody` and `harbor context`
 * prints those words to a human. Renaming them for the wire would give one
 * fact two spellings.
 */
const ownerEnum = z.enum(['harbor', 'other-tool', 'nobody']);

const reportedSkillSchema = z.object({
  name: z.string().trim().min(1).max(200),
  owner: ownerEnum,
  /**
   * Capped, because it is an estimate and not a measurement. A skill
   * whose index row prices above this is a file the meter mis-read, and a
   * bounded number keeps one bad frontmatter parse from dominating every
   * aggregate the governance row is built from.
   */
  tokens: z.number().int().min(0).max(1_000_000),
  undiscoverable: z.boolean(),
});

/**
 * 500, and it is a different number from `MAX_FILES` on purpose. The file
 * list counts what WE sent; this counts everything on the disk, ours and not,
 * and the machine this was written on carries 41. A laptop past 500 distinct
 * skills is a finding, and the 400 says so rather than the table absorbing it.
 *
 * The tallies are sent alongside and are not derived from this array, so a
 * report that would exceed the cap still tells the truth about how many there
 * are - it just cannot name them all.
 */
const MAX_SKILLS = 500;

/**
 * The whole block is optional, and its absence is not an empty budget.
 * It means the CLI on that machine cannot measure one - an older client, or a
 * meter that threw. The service leaves every budget column untouched in that
 * case. Folding the two would render every not-yet-upgraded laptop
 * as carrying zero unowned skills, which is the most flattering possible lie.
 */
const budgetSchema = z.object({
  /** The FLOOR, never a total - see `unmeasuredLines`. */
  tokens: z.number().int().min(0),
  unmeasuredLines: z.number().int().min(0),
  skillsIndexed: z.number().int().min(0),
  skillsManaged: z.number().int().min(0),
  skillsOtherTool: z.number().int().min(0),
  skillsUnowned: z.number().int().min(0),
  skillsUndiscoverable: z.number().int().min(0),
  /**
   * An empty array is legal here too. A machine with no skills at all is
   * a real machine, and the four tallies beside it will read zero - which is a
   * measurement, unlike the absent block above.
   */
  skills: z.array(reportedSkillSchema).max(MAX_SKILLS),
});

export const syncReportSchema = z.object({
  machineId: z.string().trim().min(1).max(64),
  hostname: z.string().trim().min(1).max(255),
  os: z.string().trim().min(1).max(40),
  osVersion: z.string().trim().max(120).optional(),
  cliVersion: z.string().trim().max(40).optional(),
  /**
   * Optional, and its absence is meaningful: a scan run on its own knows
   * nothing about which bundle this machine is on, and `null` would be a claim.
   */
  bundleHash: z.string().trim().max(120).optional(),
  /**
   * An empty array is legal and is not a no-op. It says *this machine
   * scanned and found nothing of ours* a laptop somebody wiped. Rejecting it
   * is how a machine that lost everything keeps rendering as delivered forever.
   */
  files: z.array(reportedFileSchema).max(MAX_FILES),
  budget: budgetSchema.optional(),
});

export type SyncReportBody = z.infer<typeof syncReportSchema>;
