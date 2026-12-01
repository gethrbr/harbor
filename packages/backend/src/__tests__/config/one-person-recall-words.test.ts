/**
 * The recall block's fixed lines in the local edition speak to one person:
 * "Recalled context", "not all Harbor has", "steps
 * your agents wrote down". The cloud keeps its words, and the local lines are
 * never longer, since the block's budget reserves the hosted lines' length.
 */
import { renderHowToIndex } from '@/lib/how-to/how-to-text';
import {
  KG_RECALL_INVITATION,
  KG_RECALL_INVITATION_LOCAL,
  KG_TRUST_LEAD,
  KG_TRUST_LEAD_LOCAL,
  kgRecallInvitation,
  kgTrustLead,
} from '@/services/knowledge-graph.service';

const saved = process.env.HARBOR_EDITION;
afterEach(() => {
  if (saved === undefined) delete process.env.HARBOR_EDITION;
  else process.env.HARBOR_EDITION = saved;
});

const ITEMS = [
  { title: 'Cut a release', whenToUse: 'When tagging a version.' },
];

describe('local edition', () => {
  beforeEach(() => {
    process.env.HARBOR_EDITION = 'local';
  });

  it('opens the block for one person', () => {
    expect(kgTrustLead()).toBe(KG_TRUST_LEAD_LOCAL);
    expect(kgRecallInvitation()).toBe(KG_RECALL_INVITATION_LOCAL);
    expect(`${kgTrustLead()} ${kgRecallInvitation()}`).not.toMatch(/team/i);
  });

  it("says the how-tos are your agents' steps", () => {
    const index = renderHowToIndex(ITEMS) ?? '';
    expect(index).toContain(KG_TRUST_LEAD_LOCAL);
    expect(index).toContain('steps your agents wrote down');
    expect(index).not.toContain("your team's agents");
  });
});

it('the local lines fit in the space the cloud lines reserve', () => {
  expect(KG_TRUST_LEAD_LOCAL.length).toBeLessThanOrEqual(KG_TRUST_LEAD.length);
  expect(KG_RECALL_INVITATION_LOCAL.length).toBeLessThanOrEqual(
    KG_RECALL_INVITATION.length
  );
});
