/**
 * Shared by the knowledge tests: the shared fixtures, a scratch home for
 * every test, and a fake of Harbor's side (no database, no model).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type KnowledgeSnapshot,
  knowledgeSnapshotSchema,
} from '@/knowledge/contract';
import type {
  Actor,
  GuardrailInput,
  HarborPort,
} from '@/knowledge/harbor-port';
import type { LiveRule } from '@/knowledge/harbor-rules';

const FIXTURES = join(__dirname, '..', '..', 'knowledge', '__fixtures__');

export function fixtureSnapshot(mode: 'multi' | 'solo'): KnowledgeSnapshot {
  return knowledgeSnapshotSchema.parse(
    JSON.parse(readFileSync(join(FIXTURES, `snapshot.${mode}.json`), 'utf8'))
  );
}

/** The origin the fixtures give a repo. */
export function fixtureOrigin(repoId: string): string {
  return `https://github.com/example/${repoId}`;
}

/**
 * The Harbor rules the fixture snapshots show, as the database would list
 * them: the fake starts with these, so a merge leaves the fixtures as they are.
 */
export function fixtureLiveRules(): LiveRule[] {
  return fixtureSnapshot('multi')
    .items.filter((i) => i.source.kind === 'harbor')
    .map((i) => ({
      id: i.source.path.slice('harbor:'.length),
      text: i.text,
      createdAt: new Date(i.writtenAt ?? '2026-11-10T12:00:00.000Z'),
      origins: i.repoId === null ? null : [fixtureOrigin(i.repoId)],
    }));
}

/** A snapshot with the full text of its files, the way the scanner would send it. */
export function withFiles(
  snapshot: KnowledgeSnapshot,
  files: Record<string, string>
): KnowledgeSnapshot {
  return {
    ...snapshot,
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
  };
}

/**
 * A scratch HOME, HARBOR_HOME and HARBOR_DATA_DIR for one test, so nothing
 * reads or writes the real home folder. Returns the cleanup.
 */
export function scratchHome(): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-knowledge-'));
  const saved = {
    HOME: process.env.HOME,
    HARBOR_HOME: process.env.HARBOR_HOME,
    HARBOR_DATA_DIR: process.env.HARBOR_DATA_DIR,
  };
  process.env.HOME = dir;
  process.env.HARBOR_HOME = join(dir, '.harbor');
  process.env.HARBOR_DATA_DIR = join(dir, '.harbor', 'data');
  return {
    dir,
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface FakeHarbor extends HarborPort {
  /** Rules already in Harbor before the test; `liveRules` lists them first. */
  live: LiveRule[];
  /** Rules from `live` that `retireRule` retired; `restoreRule` puts them back. */
  retiredLive: LiveRule[];
  /** Rules the test made through `createRule`. */
  rules: { id: string; text: string; repo: string | null; retired: boolean }[];
  guardrails: {
    id: string;
    input: GuardrailInput;
    repo: string | null;
    removed: boolean;
  }[];
  /** Makes the next createRule throw. */
  failNextRule: boolean;
}

export function fakeHarbor(overrides: Partial<HarborPort> = {}): FakeHarbor {
  const fake: FakeHarbor = {
    live: fixtureLiveRules(),
    retiredLive: [],
    rules: [],
    guardrails: [],
    failNextRule: false,
    async workspaceFor() {
      return 'ws-test';
    },
    async citations() {
      return [];
    },
    async promptStats() {
      return { averageTokens: 120, prompts: 40, promptsWithNone: 6 };
    },
    async embed() {
      return null;
    },
    judge() {
      return null;
    },
    async liveRules() {
      const made = fake.rules
        .filter((r) => !r.retired)
        .map((r) => ({
          id: r.id,
          text: r.text,
          createdAt: new Date('2026-11-20T12:00:00.000Z'),
          origins: r.repo === null ? null : [fixtureOrigin(r.repo)],
        }));
      return [...fake.live, ...made];
    },
    async createRule(_actor: Actor, text, repo) {
      if (fake.failNextRule) {
        fake.failNextRule = false;
        throw new Error('rule write failed');
      }
      const id = `rule-${fake.rules.length + 1}`;
      fake.rules.push({ id, text, repo: repo?.id ?? null, retired: false });
      return id;
    },
    async retireRule(_actor, id) {
      const rule = fake.rules.find((r) => r.id === id);
      if (rule) rule.retired = true;
      const at = fake.live.findIndex((r) => r.id === id);
      if (at >= 0) fake.retiredLive.push(...fake.live.splice(at, 1));
    },
    async restoreRule(_actor, id) {
      const rule = fake.rules.find((r) => r.id === id);
      if (rule) rule.retired = false;
      const at = fake.retiredLive.findIndex((r) => r.id === id);
      if (at >= 0) fake.live.push(...fake.retiredLive.splice(at, 1));
    },
    async editRule(_actor, id, text) {
      const rule = fake.rules.find((r) => r.id === id);
      if (!rule) throw new Error(`no rule ${id}`);
      rule.text = text;
    },
    async createGuardrail(_actor, input, repo) {
      const id = `guard-${fake.guardrails.length + 1}`;
      fake.guardrails.push({
        id,
        input,
        repo: repo?.id ?? null,
        removed: false,
      });
      return id;
    },
    async removeGuardrail(_actor, id) {
      const guard = fake.guardrails.find((g) => g.id === id);
      if (guard) guard.removed = true;
    },
    ...overrides,
  };
  return fake;
}
