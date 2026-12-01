const guardrailFindMany = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: { guardrail: { findMany: guardrailFindMany } },
}));

import { GuardrailMode, GuardrailOrigin } from '@prisma/client';

import { GUARDRAIL_CATALOG } from '@/lib/guardrails/catalog';
import {
  createGuardrailSchema,
  updateGuardrailSchema,
} from '@/lib/validations/guardrail.validation';
import { GuardrailService } from '@/services/guardrail.service';

const ATTACK = '**?**?**?**?**?**?**?**?**?**?Q';

const create = (pathGlob: string[], notPathGlob?: string[]) =>
  createGuardrailSchema.safeParse({
    title: 'Probe',
    origin: GuardrailOrigin.AUTHORED,
    matcher: {
      id: 'probe',
      pathGlob,
      ...(notPathGlob && { notPathGlob }),
    },
  });

describe('the schema refuses a glob the matcher cannot finish in bounded time', () => {
  it.each([
    ['the attack pattern', ATTACK],
    ['three recursive groups, each beside a question mark', '**?**?**?Q'],
    ['five recursive groups between letters', `${'**a'.repeat(5)}Q`],
    ['five recursive segments between letters', `${'**/a'.repeat(5)}Q`],
    ['five single stars', '*a*b*c*d*e'],
  ])('refuses %s', (_label, glob) => {
    const result = create([glob]);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(/at most 4 wildcards/);
  });

  it('refuses it in notPathGlob too', () => {
    expect(create(['**/.env'], [ATTACK]).success).toBe(false);
  });

  it('refuses it on update', () => {
    const result = updateGuardrailSchema.safeParse({
      matcher: { id: 'probe', pathGlob: [ATTACK] },
    });
    expect(result.success).toBe(false);
  });

  it.each([
    ['a nested test path', '**/src/**/test/**/*.ts'],
    ['two recursive groups beside question marks', '**?**?Q'],
    ['question marks away from any star', '**/v??/migration.sql'],
    ['a run of recursive segments, which is one group', `${'**/'.repeat(13)}x`],
  ])('accepts %s', (_label, glob) => {
    expect(create([glob]).success).toBe(true);
  });

  it('accepts every file glob the catalog ships', () => {
    const globs = GUARDRAIL_CATALOG.flatMap((entry) =>
      'pathGlob' in entry.matcher ? [...entry.matcher.pathGlob] : []
    );
    expect(globs.length).toBeGreaterThan(0);
    for (const glob of globs) expect(create([glob]).success).toBe(true);
  });
});

describe('a stored row with an unbounded glob is not served', () => {
  const row = (id: string, matcher: Record<string, unknown>) => ({
    id,
    title: id,
    matcher,
    mode: GuardrailMode.OBSERVE,
    remedy: null,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    evidence: null,
  });

  beforeEach(() => {
    guardrailFindMany.mockResolvedValue([
      row('g_attack', { id: 'watch-everything', pathGlob: [ATTACK] }),
      row('g_attack_not', {
        id: 'watch-not',
        pathGlob: ['**/.env'],
        notPathGlob: [ATTACK],
      }),
      row('g_env', { id: 'block-dotenv', pathGlob: ['**/.env'] }),
      row('g_git', {
        id: 'git-push-force',
        program: 'git',
        subcommand: 'push',
      }),
    ]);
  });

  it('serves every other rule, file and command', async () => {
    const served = await new GuardrailService().syncSet('ws_74', [], {
      spaces: true,
    });
    expect(served.map((r) => r.id)).toEqual(['g_env', 'g_git']);
  });

  it('the list marks the rows no machine receives', async () => {
    const listed = await new GuardrailService().list('ws_74', {
      readableSpaceIds: [],
    });
    expect(
      Object.fromEntries(listed.map((r) => [r.id, r.servedToMachines]))
    ).toEqual({
      g_attack: false,
      g_attack_not: false,
      g_env: true,
      g_git: true,
    });
  });
});
