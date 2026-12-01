const conventionFindFirst = jest.fn();
const spaceFindMany = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    convention: { findFirst: conventionFindFirst },
    space: { findMany: spaceFindMany },
  },
}));

const mockResolveActor = jest.fn();
jest.mock('@/lib/utils/usage-actor', () => ({
  resolveWorkspaceUsageActor: (...args: unknown[]) => mockResolveActor(...args),
}));

const PII = { posture: 'mask' };
jest.mock('@/lib/kg/workspace-people', () => ({
  workspacePii: jest.fn(async () => PII),
}));

const mockDraft = jest.fn();
jest.mock('@/lib/kg/guardrail-drafter', () => ({
  ...jest.requireActual('@/lib/kg/guardrail-drafter'),
  draftGuardrailMatcher: (...args: unknown[]) => mockDraft(...args),
}));

import { ContextScopeLevel, ConventionStatus } from '@prisma/client';

import { GuardrailService, titleFromRule } from '@/services/guardrail.service';

const WS = 'ws_1';
const USER = 'usr_curator';
const CONVENTION = 'conv_1';
const BODY =
  'Deploys go through staging first: run `journey-deploy staging`, never `journey-deploy prod` from a laptop.';

function row(overrides: Record<string, unknown> = {}) {
  return {
    body: BODY,
    status: ConventionStatus.ACTIVE,
    scopeLevel: ContextScopeLevel.PROJECT,
    spaceId: 'prj_alpha',
    spaceIds: ['prj_alpha'],
    ...overrides,
  };
}

describe('GuardrailService.draftFromConvention', () => {
  let service: GuardrailService;
  const draft = () =>
    service.draftFromConvention({
      workspaceId: WS,
      userId: USER,
      conventionId: CONVENTION,
    });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new GuardrailService();
    conventionFindFirst.mockResolvedValue(row());
    spaceFindMany.mockResolvedValue([{ id: 'prj_alpha', name: 'Alpha' }]);
    mockResolveActor.mockResolvedValue('usr_owner');
    mockDraft.mockResolvedValue({
      outcome: 'matcher',
      matcher: { program: 'journey-deploy', argv: ['prod'] },
      title: 'Deploys go through staging first.',
      reason: 'Catches journey-deploy prod.',
    });
  });

  it('reads the rule inside this workspace only', async () => {
    await draft();

    expect(conventionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CONVENTION, workspaceId: WS } })
    );
  });

  it('404s a rule from another workspace without drafting', async () => {
    conventionFindFirst.mockResolvedValue(null);

    await expect(draft()).rejects.toMatchObject({ statusCode: 404 });
    expect(mockDraft).not.toHaveBeenCalled();
  });

  it('409s a rule that is no longer active', async () => {
    conventionFindFirst.mockResolvedValue(
      row({ status: ConventionStatus.ARCHIVED })
    );

    await expect(draft()).rejects.toMatchObject({ statusCode: 409 });
    expect(mockDraft).not.toHaveBeenCalled();
  });

  it('drafts on every plan, billed as guardrail_draft with the workspace PII', async () => {
    await draft();

    expect(mockDraft).toHaveBeenCalledWith({
      ruleBody: BODY,
      meter: {
        workspaceId: WS,
        userId: 'usr_owner',
        feature: 'guardrail_draft',
      },
      pii: PII,
    });
  });

  it('titles the matcher with the rule itself when the rule fits', async () => {
    // The model's shorter sentence drops the "why", which is the one thing
    // the agent being refused does not already know.
    await expect(draft()).resolves.toEqual({
      outcome: 'matcher',
      conventionId: CONVENTION,
      matcher: { program: 'journey-deploy', argv: ['prod'] },
      title: BODY,
      reason: 'Catches journey-deploy prod.',
      spaces: [{ id: 'prj_alpha', name: 'Alpha' }],
    });
  });

  it('takes the model’s title for a rule too long to be one', async () => {
    conventionFindFirst.mockResolvedValue(
      row({ body: `${BODY} ${'More context. '.repeat(20)}` })
    );

    await expect(draft()).resolves.toMatchObject({
      title: 'Deploys go through staging first.',
    });
  });

  it('falls back to the rule’s first sentence when the model gave no title', async () => {
    conventionFindFirst.mockResolvedValue(
      row({ body: `Never run it. ${'More context. '.repeat(20)}` })
    );
    mockDraft.mockResolvedValue({
      outcome: 'matcher',
      matcher: { program: 'journey-deploy', argv: ['prod'] },
      title: null,
      reason: 'Catches journey-deploy prod.',
    });

    await expect(draft()).resolves.toMatchObject({ title: 'Never run it.' });
  });

  it('passes an unbindable answer through with its reason and no matcher', async () => {
    mockDraft.mockResolvedValue({
      outcome: 'unbindable',
      reason: 'A naming rule, not a command.',
    });

    await expect(draft()).resolves.toEqual({
      outcome: 'unbindable',
      conventionId: CONVENTION,
      matcher: null,
      title: BODY,
      reason: 'A naming rule, not a command.',
      spaces: [{ id: 'prj_alpha', name: 'Alpha' }],
    });
  });

  it('opens a failed draft with the title filled and the pattern empty', async () => {
    mockDraft.mockResolvedValue({ outcome: 'failed' });

    await expect(draft()).resolves.toEqual({
      outcome: 'failed',
      conventionId: CONVENTION,
      matcher: null,
      title: BODY,
      reason: null,
      spaces: [{ id: 'prj_alpha', name: 'Alpha' }],
    });
  });

  /**
   * The form saves the guardrail into one of these, so a Space's rule is
   * enforced only in repos bound to that Space.
   */
  describe('the Spaces the rule is filed in', () => {
    it('names none for a workspace-wide rule, and asks for none', async () => {
      conventionFindFirst.mockResolvedValue(
        row({
          scopeLevel: ContextScopeLevel.WORKSPACE,
          spaceId: null,
          spaceIds: [],
        })
      );

      await expect(draft()).resolves.toMatchObject({ spaces: [] });
      expect(spaceFindMany).not.toHaveBeenCalled();
    });

    it('keeps the rule’s own order, inside this workspace only', async () => {
      conventionFindFirst.mockResolvedValue(
        row({ spaceIds: ['prj_beta', 'prj_alpha'] })
      );
      spaceFindMany.mockResolvedValue([
        { id: 'prj_alpha', name: 'Alpha' },
        { id: 'prj_beta', name: 'Beta' },
      ]);

      await expect(draft()).resolves.toMatchObject({
        spaces: [
          { id: 'prj_beta', name: 'Beta' },
          { id: 'prj_alpha', name: 'Alpha' },
        ],
      });
      expect(spaceFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['prj_beta', 'prj_alpha'] }, workspaceId: WS },
        })
      );
    });

    // Rows from before multi-target reach carry the column and an empty array.
    it('reads the single column on a rule written before spaceIds', async () => {
      conventionFindFirst.mockResolvedValue(row({ spaceIds: [] }));

      await expect(draft()).resolves.toMatchObject({
        spaces: [{ id: 'prj_alpha', name: 'Alpha' }],
      });
    });

    it('leaves out a Space that no longer exists', async () => {
      conventionFindFirst.mockResolvedValue(
        row({ spaceIds: ['prj_alpha', 'prj_gone'] })
      );

      await expect(draft()).resolves.toMatchObject({
        spaces: [{ id: 'prj_alpha', name: 'Alpha' }],
      });
    });
  });
});

describe('titleFromRule', () => {
  it('keeps a rule that fits, whitespace collapsed', () => {
    expect(titleFromRule('  Never  run\nit.  ')).toBe('Never run it.');
  });

  it('takes the first sentence of a long rule', () => {
    const first = 'Never run `prisma migrate reset` on harbor_dev.';
    expect(titleFromRule(`${first} ${'More context. '.repeat(30)}`)).toBe(
      first
    );
  });

  it('clips a long rule with no short first sentence', () => {
    const title = titleFromRule('word '.repeat(100));
    expect(title.length).toBeLessThanOrEqual(200);
    expect(title.endsWith('…')).toBe(true);
  });
});
