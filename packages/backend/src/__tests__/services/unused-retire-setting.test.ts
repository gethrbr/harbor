const settingsMock = {
  upsert: jest.fn(),
  findUnique: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    workspaceAgentSettings: settingsMock,
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ workspaceAgentSettings: settingsMock }),
  },
}));

import { WorkspaceAgentGovernanceService } from '@/services/workspace-agent-governance.service';

const WS = 'ws_settings';
const DANA = 'usr_dana';

/** What the upsert was told to write on the update half. */
const written = (): Record<string, unknown> =>
  (settingsMock.upsert.mock.calls[0][0] as { update: Record<string, unknown> })
    .update;

let service: WorkspaceAgentGovernanceService;

beforeEach(() => {
  jest.clearAllMocks();
  settingsMock.upsert.mockResolvedValue({ workspaceId: WS });
  service = new WorkspaceAgentGovernanceService();
});

describe('updateSettings: the retirement policy stamp', () => {
  it('names the person who turned it on', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: null });

    await service.updateSettings(WS, { unusedRuleRetireDays: 90 }, DANA);

    expect(written()).toMatchObject({
      unusedRuleRetireDays: 90,
      unusedRuleRetireSetById: DANA,
    });
    expect(written().unusedRuleRetireSetAt).toBeInstanceOf(Date);
  });

  it('re-stamps when the window changes', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: 90 });

    await service.updateSettings(WS, { unusedRuleRetireDays: 180 }, 'usr_sam');

    expect(written()).toMatchObject({
      unusedRuleRetireDays: 180,
      unusedRuleRetireSetById: 'usr_sam',
    });
  });

  it('does NOT re-stamp a save that did not move the policy', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: 90 });

    await service.updateSettings(
      WS,
      { unusedRuleRetireDays: 90, kgAutoMode: 'auto' },
      'usr_passerby'
    );

    expect(written()).not.toHaveProperty('unusedRuleRetireSetById');
    expect(written()).not.toHaveProperty('unusedRuleRetireSetAt');
  });

  it('clears the name when the policy goes back to Never', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: 90 });

    await service.updateSettings(WS, { unusedRuleRetireDays: null }, DANA);

    expect(written()).toMatchObject({
      unusedRuleRetireDays: null,
      unusedRuleRetireSetById: null,
      unusedRuleRetireSetAt: null,
    });
  });

  it('leaves the policy alone when the field is absent', async () => {
    await service.updateSettings(WS, { kgAutoMode: 'manual' }, DANA);

    expect(settingsMock.findUnique).not.toHaveBeenCalled();
    expect(written()).toEqual({ kgAutoMode: 'manual' });
  });

  it('refuses a window nobody designed, whatever route it came in by', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: null });

    await expect(
      // 7 days is the number that made the /insights tile read "201 of 417".
      service.updateSettings(WS, { unusedRuleRetireDays: 7 }, DANA)
    ).rejects.toThrow(/Unsupported retirement window/);

    expect(settingsMock.upsert).not.toHaveBeenCalled();
  });

  it('refuses to turn the policy ON with nobody named', async () => {
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: null });

    await expect(
      service.updateSettings(WS, { unusedRuleRetireDays: 90 })
    ).rejects.toThrow(/requires an actor/);

    expect(settingsMock.upsert).not.toHaveBeenCalled();
  });

  it('…but an anonymous caller may always switch it OFF', async () => {
    // Turning it off clears both columns by design, so there is no name to
    // require and nothing to attribute. Refusing here would leave a workspace
    // unable to stop the sweep through any path that has no actor.
    settingsMock.findUnique.mockResolvedValue({ unusedRuleRetireDays: 90 });

    await service.updateSettings(WS, { unusedRuleRetireDays: null });

    expect(written()).toMatchObject({
      unusedRuleRetireDays: null,
      unusedRuleRetireSetById: null,
    });
  });
});
