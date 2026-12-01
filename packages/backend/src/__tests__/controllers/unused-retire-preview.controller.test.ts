import type { LearningKind } from '@prisma/client';
import type { Request, Response } from 'express';

const planForWorkspaceMock = jest.fn();

jest.mock('@/services/unused-rule-retirement.service', () => {
  const actual = jest.requireActual(
    '@/services/unused-rule-retirement.service'
  );
  return {
    ...actual,
    UnusedRuleRetirementService: jest.fn().mockImplementation(() => ({
      planForWorkspace: (...args: unknown[]) => planForWorkspaceMock(...args),
    })),
  };
});

jest.mock('@/services/workspace-agent-governance.service', () => ({
  WorkspaceAgentGovernanceService: jest.fn().mockImplementation(() => ({})),
}));

import { getUnusedRetirePreview } from '@/controllers/workspace-agent-settings.controller';
import {
  sweepCap,
  type UnusedRetirementPlan,
} from '@/services/unused-rule-retirement.service';

const NOW = new Date('2026-09-19T00:00:00.000Z');

const row = (n: number) => ({
  kind: 'CONVENTION' as const,
  id: `c_${n}`,
  label: `rule ${n}`,
  scopeLevel: 'WORKSPACE' as const,
  lastSignOfLife: new Date('2026-05-01T00:00:00.000Z'),
  lastServedAt: null,
  // Both null on purpose: an unowned WORKSPACE rule is the case the preview
  // has always had to render, and it is the 47% of facts the unowned-rule
  // notice exists for. The controller must not depend on either field.
  ownerId: null,
  spaceId: null,
});

const plan = (over: Partial<UnusedRetirementPlan>): UnusedRetirementPlan => ({
  workspaceId: 'ws_1',
  days: 90,
  now: NOW,
  trackingSince: new Date('2025-09-19T00:00:00.000Z'),
  coveredThrough: new Date('2026-09-17T00:00:00.000Z'),
  measured: true,
  availableFrom: new Date('2025-12-18T00:00:00.000Z'),
  activeRules: 100,
  eligible: [],
  // Spelled out with NO cast on purpose: `UnusedExemptionCounts` is a total
  // record, so adding a reason to the union breaks this line rather than
  // leaving a fixture that silently stops describing the payload.
  exemptByReason: {
    'not-active': 0,
    'always-on': 0,
    'kind-exempt': 0,
    'file-distributed': 0,
    'guardrail-cited': 0,
    provisional: 0,
    'future-expiry': 0,
    'not-measured': 0,
    'younger-than-window': 0,
    'scope-idle': 0,
    'recently-used': 0,
  },
  ...over,
});

function run(
  days: number,
  exempt?: LearningKind[]
): Promise<Record<string, unknown>> {
  const req = {
    params: { workspaceId: 'ws_1' },
    // `validateSchema` writes its parsed output back over `req.query`, so
    // `exempt` arrives here as the array its transform produced, never as the
    // comma-separated string the client sent.
    query: { days, ...(exempt === undefined ? {} : { exempt }) },
    user: { id: 'u_1' },
  } as unknown as Request;

  return new Promise((resolve) => {
    const res = {
      json: (body: { data: Record<string, unknown> }) => resolve(body.data),
    } as unknown as Response;
    void getUnusedRetirePreview(req, res, jest.fn());
  });
}

beforeEach(() => {
  planForWorkspaceMock.mockReset();
});

describe('getUnusedRetirePreview', () => {
  it('counts the whole plan while shipping only a page of it', async () => {
    const eligible = Array.from({ length: 412 }, (_, i) => row(i));
    planForWorkspaceMock.mockResolvedValue(
      plan({ activeRules: 900, eligible })
    );

    const body = await run(90);

    // The number someone with manage rights approves.
    expect(body.eligibleCount).toBe(412);
    // The list a person scrolls. Capping the count here instead would tell
    // them 200 rules leave recall when 412 do.
    expect((body.rules as unknown[]).length).toBe(200);
    expect(body.rulesTruncated).toBe(true);
  });

  it('sends the per-run cap this corpus actually gets, not the floor', async () => {
    planForWorkspaceMock.mockResolvedValue(
      plan({ activeRules: 900, eligible: [row(1)] })
    );

    const body = await run(90);

    // 10% of 900, well clear of the 50 floor, and equal to what the sweep
    // will compute on the same corpus on Sunday.
    expect(body.perRunCap).toBe(90);
    expect(body.perRunCap).toBe(sweepCap(900));
  });

  it('passes `days` through as a NUMBER, which is what validateSchema coerced', async () => {
    planForWorkspaceMock.mockResolvedValue(plan({}));

    await run(180);

    // The controller casts `req.query` rather than parsing it, so this is the
    // assertion standing in for that cast: a string "180" here would reach
    // `planForWorkspace` and produce a window nobody asked for.
    expect(planForWorkspaceMock).toHaveBeenCalledWith('ws_1', 180, {});
  });

  it('judges against the unsaved exempt list, not the stored one', async () => {
    planForWorkspaceMock.mockResolvedValue(plan({}));

    await run(90, ['GOTCHA', 'PATTERN']);

    expect(planForWorkspaceMock).toHaveBeenCalledWith('ws_1', 90, {
      exemptKinds: ['GOTCHA', 'PATTERN'],
    });
  });

  it('an EMPTY override is not the same request as no override', async () => {
    planForWorkspaceMock.mockResolvedValue(plan({}));

    await run(90, []);
    expect(planForWorkspaceMock).toHaveBeenCalledWith('ws_1', 90, {
      exemptKinds: [],
    });

    planForWorkspaceMock.mockClear();
    await run(90);
    expect(planForWorkspaceMock).toHaveBeenCalledWith('ws_1', 90, {});
  });

  it('carries `measured: false` through as a normal answer', async () => {
    planForWorkspaceMock.mockResolvedValue(
      plan({
        measured: false,
        eligible: [],
        trackingSince: new Date('2026-09-01T00:00:00.000Z'),
        availableFrom: new Date('2026-11-30T00:00:00.000Z'),
      })
    );

    const body = await run(90);

    expect(body.measured).toBe(false);
    expect(body.eligibleCount).toBe(0);
    expect(body.availableFrom).toEqual(new Date('2026-11-30T00:00:00.000Z'));
  });
});
