// Claude Code's skills by where they come from, priced against how often they are used.
//
// The method is context-tax's ledger (src/ledger/index.ts and src/ledger/types.ts there,
// `perCall`): a skill list is sent on every turn whether or not a skill is used, so what a
// use really costs is the list's tokens per turn times every turn taken, over the uses.
// Dividing the per-turn figure alone would make a plugin used once look almost free.
//
// Only Claude Code is priced: its skill uses are the only ones the transcripts show, and
// plugins are Claude Code's.

import type { SkillSourceCost, SkillUse } from './contract.js';

/**
 * Claude Code's turns and chats in the window, all of them and per repo id, only where a
 * person worked: in a repo or their home folder, never Harbor's own runs in a temp folder.
 * `read`: what Claude Code reads before every message there (the Tools page's total), per
 * repo id; `readAll` the same for a source every chat gets.
 */
export interface TurnCounts {
  readonly all: number;
  readonly byRepo: ReadonlyMap<string, number>;
  readonly chats?: number;
  readonly chatsByRepo?: ReadonlyMap<string, number>;
  readonly readAll?: number | null;
  readonly readByRepo?: ReadonlyMap<string, number>;
}

export interface CountTurnsOptions {
  readonly turns: ReadonlyArray<{ readonly cwd: string | null }>;
  readonly chats: ReadonlyArray<{ readonly cwd: string | null }>;
  /** The scanned repo a folder works on, by id; null outside every scanned repo. */
  readonly repoIdOf: (cwd: string) => string | null;
  readonly home: string;
  /** Folders whose sessions are not the person's: the temp folders Harbor's own reviews run in. */
  readonly skipUnder: readonly string[];
  /** What Claude Code reads before every message, per repo id: the Tools page's total there. */
  readonly readByRepo: ReadonlyMap<string, number>;
}

/**
 * Turns and chats where a person worked: in a scanned repo or under their home folder.
 * A session in a temp folder (Harbor's own `harbor-review-cc-*` runs) or with no folder
 * is left out, as the per-repo session counts leave it out. `readAll`, for a source every
 * chat gets, is the read total of the repo with the most turns: where Claude Code is used most.
 */
export function countTurns(opts: CountTurnsOptions): TurnCounts {
  const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);
  const place = (cwd: string | null): { ok: boolean; repoId: string | null } => {
    if (cwd === null || opts.skipUnder.some((dir) => under(cwd, dir))) return { ok: false, repoId: null };
    const repoId = opts.repoIdOf(cwd);
    return { ok: repoId !== null || under(cwd, opts.home), repoId };
  };
  const tally = (list: CountTurnsOptions['turns']): { all: number; byRepo: Map<string, number> } => {
    const byRepo = new Map<string, number>();
    let all = 0;
    for (const { cwd } of list) {
      const at = place(cwd);
      if (!at.ok) continue;
      all += 1;
      if (at.repoId !== null) byRepo.set(at.repoId, (byRepo.get(at.repoId) ?? 0) + 1);
    }
    return { all, byRepo };
  };
  const turns = tally(opts.turns);
  const chats = tally(opts.chats);
  let busiest: string | null = null;
  for (const [repoId, n] of turns.byRepo) {
    if (!opts.readByRepo.has(repoId)) continue;
    if (busiest === null || n > (turns.byRepo.get(busiest) ?? 0)) busiest = repoId;
  }
  return {
    all: turns.all,
    byRepo: turns.byRepo,
    chats: chats.all,
    chatsByRepo: chats.byRepo,
    readAll: busiest === null ? null : (opts.readByRepo.get(busiest) ?? null),
    readByRepo: opts.readByRepo,
  };
}

/** Tokens per use, as context-tax rounds it; null without a measured use. */
export function costPerUse(tokensPerTurn: number, turns: number, uses: number | null): number | null {
  return uses === null || uses === 0 ? null : Math.round((tokensPerTurn * turns) / uses);
}

/**
 * Each source of Claude Code skills (a plugin, per project when only one project turns it
 * on; your own; each project's; built-in), most tokens over the window first.
 */
export function skillSourceCosts(rows: readonly SkillUse[], turns: TurnCounts): SkillSourceCost[] {
  const groups = new Map<string, SkillUse[]>();
  for (const row of rows) {
    if (row.agent !== 'claude') continue;
    const repoId = row.source === 'user' || row.source === 'built-in' ? null : row.repoId;
    const key = [row.source, row.plugin ?? '', repoId ?? ''].join('\u0000');
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  const out: SkillSourceCost[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const repoId = first.source === 'user' || first.source === 'built-in' ? null : first.repoId;
    const tokensPerTurn = group.reduce((sum, row) => sum + row.tokens, 0);
    const uses30 = group.some((row) => row.uses30 === null) ? null : group.reduce((sum, row) => sum + (row.uses30 ?? 0), 0);
    const turns30 = repoId === null ? turns.all : (turns.byRepo.get(repoId) ?? 0);
    const chats30 = repoId === null ? turns.chats : turns.chatsByRepo === undefined ? undefined : (turns.chatsByRepo.get(repoId) ?? 0);
    const readTokens = repoId === null ? turns.readAll : turns.readByRepo?.get(repoId);
    out.push({
      source: first.source,
      plugin: first.plugin,
      repoId,
      skills: group.length,
      uses30,
      tokensPerTurn,
      turns30,
      costPerUse: costPerUse(tokensPerTurn, turns30, uses30),
      ...(chats30 === undefined ? {} : { chats30 }),
      ...(readTokens === undefined || readTokens === null ? {} : { readTokens }),
    });
  }
  return out.sort(
    (a, b) =>
      b.tokensPerTurn * b.turns30 - a.tokensPerTurn * a.turns30 ||
      (a.plugin ?? a.source).localeCompare(b.plugin ?? b.source) ||
      (a.repoId ?? '').localeCompare(b.repoId ?? '')
  );
}
