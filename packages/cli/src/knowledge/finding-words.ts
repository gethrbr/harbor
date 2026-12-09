// What a finding is, in the words the app's Needs you page uses
// (`frontend/app/components/km/model.ts`, KIND_LABELS and KIND_HINTS), so a
// card reads the same in the terminal as in the app.

import type { Change } from './apply/changes.js';
import type { Finding, FindingKind } from './contract.js';

export const KIND_LABELS: Record<FindingKind, string> = {
  broken: 'Keeps being ignored',
  cost: 'Read before every message',
  conflict: 'They disagree',
  share: 'Only some agents know this',
  double: 'Said more than once',
  stale: 'Out of date',
  'memory-stale': 'An old note',
  'memory-old': 'An old project note',
  'memory-unlisted': "Notes Claude can't find",
  missed: 'Never read',
  cut: 'Cut off: the agent reads only the start',
  unused: 'Never used',
  'dead-end': 'Tried and dropped',
  learned: 'Something you said',
  'plugin-unused': 'Plugins you hardly use',
};

/** One plain line under a kind whose name alone does not say why it matters. */
export const KIND_HINTS: Partial<Record<FindingKind, string>> = {
  broken: 'Your agents ran something a rule of yours says not to.',
  'memory-unlisted': 'Claude only finds notes listed in MEMORY.md.',
  missed: 'The agent never opens these files, so it never sees what they say.',
  cut: 'The file or list is longer than the agent reads, so the end is lost.',
  'plugin-unused': 'Claude Code lists every skill of a plugin before every message, used or not.',
};

/** The unused-skills card: its changes are skill switches, so its rows are skills to pick. */
export function isSkillsCard(finding: Finding): boolean {
  return finding.options.some((option) => (option.changes as readonly Change[]).some((change) => change.type === 'skill-setting'));
}

/** What a card is, as the app's queue names it. */
export function kindLabel(finding: Finding): string {
  return isSkillsCard(finding) ? 'Skills you never use' : KIND_LABELS[finding.kind];
}
