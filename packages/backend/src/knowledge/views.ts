/**
 * The read routes' answers, made from the stored snapshot and findings:
 * the item list, the cost of one agent's prompt in one repo, and the Map.
 */
import type { UsageCount } from './checks';
import type {
  AgentId,
  CostResponse,
  Finding,
  KnowledgeItem,
  KnowledgeItemView,
  KnowledgeSnapshot,
  KnowledgeSummary,
  MapCorner,
  MapResponse,
  SourceKind,
} from './contract';
import { AGENT_LABEL, isMemory, SOURCE_LABEL } from './labels';
import { noteWords } from './relocate';
import { ownValue } from './store';
import { inPart } from './text';
import { OTHER_TOPIC } from './topics';

/**
 * A repo's items, the files its CLAUDE.md imports from another repo, and the
 * machine-wide ones; every item when `repoId` is absent.
 */
export function inRepo(
  item: KnowledgeItem,
  repoId: string | undefined | null
): boolean {
  return (
    repoId === undefined ||
    repoId === null ||
    item.repoId === null ||
    item.repoId === repoId ||
    (item.importedBy ?? []).includes(repoId)
  );
}

export function itemViews(
  snapshot: KnowledgeSnapshot,
  topics: Record<string, string>,
  usage: Record<string, UsageCount>,
  repoId: string | undefined
): KnowledgeItemView[] {
  const broken = new Map<string, number>();
  for (const run of snapshot.broken)
    broken.set(run.itemId, (broken.get(run.itemId) ?? 0) + 1);
  return snapshot.items
    .filter((item) => inRepo(item, repoId))
    .map((item) => {
      const said = isMemory(item.source.kind)
        ? noteWords(item, snapshot.files)
        : item.text;
      return {
        ...item,
        topic: ownValue(topics, item.id) ?? OTHER_TOPIC,
        usedCount: ownValue(usage, item.id)?.last30 ?? null,
        brokenCount: broken.get(item.id) ?? 0,
        ...(said !== item.text ? { said } : {}),
      };
    });
}

/**
 * What each open cut leaves of its file, as a share of the file's text, by
 * path. Only a cost card's `cut` option cuts anything.
 */
function cutShares(findings: readonly Finding[]): Map<string, number> {
  const shares = new Map<string, number>();
  for (const finding of findings) {
    if (finding.kind !== 'cost' || finding.status !== 'open') continue;
    const cut = finding.options.find((o) => o.id === 'cut');
    for (const change of cut?.changes ?? []) {
      if (change.type !== 'file-edit' || change.before.length === 0) continue;
      shares.set(change.path, change.after.length / change.before.length);
    }
  }
  return shares;
}

/** Measured tokens of one prompt, before and after every open cut. */
function beforeAfter(
  parts: KnowledgeSnapshot['context'][number]['parts'],
  shares: Map<string, number>
): { before: number; after: number } {
  let before = 0;
  let after = 0;
  for (const part of parts) {
    if (!part.measured || part.tokens === null) continue;
    before += part.tokens;
    const share = part.path === null ? undefined : shares.get(part.path);
    after +=
      share === undefined ? part.tokens : Math.round(part.tokens * share);
  }
  return { before, after };
}

/**
 * One agent's prompt in one repo, part by part. Null when nothing was measured
 * for that pair. `agent` defaults to the first agent found, `repoId` to the
 * first repo measured for it.
 */
export function costView(
  snapshot: KnowledgeSnapshot,
  findings: readonly Finding[],
  usage: Record<string, UsageCount>,
  harbor: CostResponse['harbor'],
  agent: AgentId | undefined,
  repoId: string | undefined
): CostResponse | null {
  const who = agent ?? snapshot.agents[0];
  const measured = snapshot.context.filter((c) => c.agent === who);
  const repo = repoId ?? measured[0]?.repoId;
  const cost = measured.find((c) => c.repoId === repo);
  if (!cost) return null;
  return {
    agent: cost.agent,
    repoId: cost.repoId,
    parts: cost.parts.map((part) => {
      if (part.path === null)
        return { ...part, usedPercent: null, findingId: null };
      const partPath = part.path;
      const items = snapshot.items.filter((i) => inPart(i, partPath));
      const counted = items.filter((i) => ownValue(usage, i.id) !== undefined);
      const used = counted.filter(
        (i) => (ownValue(usage, i.id)?.last30 ?? 0) > 0
      );
      const finding = findings.find(
        (f) =>
          (f.kind === 'cost' || f.kind === 'memory-stale') &&
          f.repoId === cost.repoId &&
          f.evidence.some(
            (e) =>
              e.path !== null &&
              (e.path === partPath || e.path.startsWith(`${partPath}/`))
          )
      );
      return {
        ...part,
        usedPercent:
          counted.length > 0
            ? Math.round((used.length / counted.length) * 100)
            : null,
        findingId: finding?.id ?? null,
      };
    }),
    harbor,
    cut: beforeAfter(cost.parts, cutShares(findings)),
  };
}

/** The items a finding's evidence points at. */
function evidenceItems(
  snapshot: KnowledgeSnapshot,
  finding: Finding
): KnowledgeItem[] {
  return finding.evidence.flatMap((e) => {
    const item = snapshot.items.find(
      (i) =>
        i.source.path === e.path &&
        i.source.line === e.line &&
        i.text === e.text
    );
    return item ? [item] : [];
  });
}

/** With several agents the corners are the agents; with one, its four biggest sources. */
function cornersFor(
  snapshot: KnowledgeSnapshot,
  items: readonly KnowledgeItem[]
): MapCorner[] {
  if (snapshot.agents.length > 1) {
    return snapshot.agents.map((id) => ({
      type: 'agent',
      id,
      label: AGENT_LABEL[id],
    }));
  }
  const counts = new Map<SourceKind, number>();
  for (const item of items)
    counts.set(item.source.kind, (counts.get(item.source.kind) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([id]) => ({ type: 'source', id, label: SOURCE_LABEL[id] }));
}

function reaches(corner: MapCorner, item: KnowledgeItem): boolean {
  return corner.type === 'agent'
    ? item.loadedBy.includes(corner.id)
    : item.source.kind === corner.id;
}

/** Null when `repoId` names no repo in the snapshot. Defaults to the first repo. */
export function mapView(
  snapshot: KnowledgeSnapshot,
  findings: readonly Finding[],
  topics: Record<string, string>,
  repoId: string | undefined
): MapResponse | null {
  const repo = repoId ?? snapshot.repos[0]?.id ?? null;
  if (repo !== null && !snapshot.repos.some((r) => r.id === repo)) return null;
  const items = snapshot.items.filter((i) => inRepo(i, repo));
  const corners = cornersFor(snapshot, items);
  const topicOf = (item: KnowledgeItem): string =>
    ownValue(topics, item.id) ?? OTHER_TOPIC;

  const topicCounts = new Map<string, number>();
  for (const item of items)
    topicCounts.set(topicOf(item), (topicCounts.get(topicOf(item)) ?? 0) + 1);

  const coverage: MapResponse['coverage'] = [];
  for (const corner of corners) {
    const counts = new Map<string, number>();
    for (const item of items) {
      if (reaches(corner, item))
        counts.set(topicOf(item), (counts.get(topicOf(item)) ?? 0) + 1);
    }
    for (const [topic, count] of counts)
      coverage.push({ corner: corner.id, topic, count });
  }

  const disagreements: MapResponse['disagreements'] = [];
  for (const finding of findings) {
    if (finding.kind !== 'conflict' || finding.status !== 'open') continue;
    if (repo !== null && finding.repoId !== null && finding.repoId !== repo)
      continue;
    const [a, b] = evidenceItems(snapshot, finding);
    if (!a || !b) continue;
    const topic = topicOf(a);
    for (const x of corners.filter((c) => reaches(c, a) && !reaches(c, b))) {
      for (const y of corners.filter((c) => reaches(c, b) && !reaches(c, a))) {
        disagreements.push({
          topic,
          corners: [x.id, y.id],
          findingId: finding.id,
        });
      }
    }
  }

  return {
    repoId: repo,
    corners,
    topics: [...topicCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count })),
    coverage,
    disagreements,
  };
}

/** First open's numbers. A null snapshot answers the empty summary. */
export function summaryView(
  snapshot: KnowledgeSnapshot | null,
  findings: readonly Finding[]
): KnowledgeSummary {
  if (!snapshot) {
    return {
      takenAt: null,
      agents: [],
      repos: [],
      sessions: { count: 0, days: 0, byAgent: {} },
      items: 0,
      findingsOpen: 0,
      tokensPerPrompt: {},
      tokensAfterCut: {},
    };
  }
  const shares = cutShares(findings);
  const tokensPerPrompt: Partial<Record<AgentId, number>> = {};
  const tokensAfterCut: Partial<Record<AgentId, number>> = {};
  const average = (values: number[]): number =>
    Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  for (const agent of snapshot.agents) {
    const totals = snapshot.context
      .filter((c) => c.agent === agent)
      .map((c) => beforeAfter(c.parts, shares));
    if (totals.length === 0) continue;
    tokensPerPrompt[agent] = average(totals.map((t) => t.before));
    tokensAfterCut[agent] = average(totals.map((t) => t.after));
  }
  return {
    takenAt: snapshot.takenAt,
    agents: snapshot.agents,
    repos: snapshot.repos.map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.connected === undefined ? {} : { connected: r.connected }),
    })),
    sessions: snapshot.sessions,
    items: snapshot.items.length,
    findingsOpen: findings.filter((f) => f.status === 'open').length,
    tokensPerPrompt,
    tokensAfterCut,
    ...(snapshot.giveFiles === undefined
      ? {}
      : { giveFiles: snapshot.giveFiles }),
  };
}
