// `harbor settings`: the brain settings in the terminal. On the local edition
// the web app has no page for them, so this is where a solo dev changes them.
//
// Saving the capture mode also sends `reviewPolicy: high_risk`, exactly as
// the web page does; the page reads "manual" off `reviewPolicy: all` too, and
// so does this.

import {
  getBrainSettings,
  getCharBudget,
  previewRetire,
  saveBrainSettings,
  setCharBudget,
  signedInSession,
  type BrainSettings,
  type CaptureMode,
  type CharBudget,
  type RetireKind,
} from '../console-api.js';
import { ConsoleUsageError, count, plural } from '../console-format.js';
import { confirmed } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import type { SpacePromptIo } from '../space-choice.js';

export const SETTING_NAMES = ['capture', 'corrections', 'retire', 'keep', 'budget'] as const;
export type SettingName = (typeof SETTING_NAMES)[number];

const CAPTURE_HINT: Record<CaptureMode, string> = {
  manual: 'everything waits for review',
  hybrid: "rules, gotchas, patterns and memories go live on their own",
  auto: 'also agent-instruction files, meeting notes and Sentry errors',
};

const KIND_WORD: Record<RetireKind, string> = {
  CONVENTION: 'rules',
  PATTERN: 'patterns',
  GOTCHA: 'gotchas',
  FACT: 'memories',
};

/** A kind typed back, in the plural the list prints or the singular. */
const KIND_BY_WORD = new Map<string, RetireKind>([
  ...Object.entries(KIND_WORD).map(([kind, word]) => [word, kind as RetireKind] as const),
  ['rule', 'CONVENTION'],
  ['pattern', 'PATTERN'],
  ['gotcha', 'GOTCHA'],
  ['memory', 'FACT'],
]);

export const SETTINGS_USAGE = [
  'harbor settings                          every setting and its value',
  'harbor settings capture manual|hybrid|auto',
  'harbor settings corrections on|off       write a rule when you correct your agent',
  'harbor settings retire 60|90|180|never   archive rules agents have not used in that many days',
  'harbor settings keep rules,patterns,gotchas,memories|none',
  '                                         kinds never archived for going unused',
  'harbor settings budget <500-8000>|default  characters of knowledge per lookup',
].join('\n');

export interface SettingsOptions {
  readonly endpoints: Endpoints;
  /** No name lists them all. */
  readonly name?: string;
  readonly value?: string;
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
}

export interface SettingLine {
  readonly name: SettingName;
  readonly value: string;
  readonly about: string;
}

export interface SettingsResult {
  readonly settings: readonly SettingLine[];
  readonly done: string | null;
}

/** The mode the page shows: `reviewPolicy: all` is Manual whatever the mode says. */
export function captureMode(s: BrainSettings): CaptureMode {
  return s.reviewPolicy === 'all' ? 'manual' : (s.kgAutoMode ?? 'hybrid');
}

function lines(s: BrainSettings, budget: CharBudget): SettingLine[] {
  const mode = captureMode(s);
  const days = s.unusedRuleRetireDays;
  const kept = s.unusedRuleRetireExemptKinds ?? [];
  return [
    { name: 'capture', value: mode, about: CAPTURE_HINT[mode] },
    {
      name: 'corrections',
      value: s.learnFromCorrections === false ? 'off' : 'on',
      about: 'when you correct your agent, Harbor writes the rule you meant',
    },
    {
      name: 'retire',
      value: days === null ? 'never' : `${days}`,
      about: days === null ? 'unused rules are suggested in Review, not archived' : `rules agents have not used in ${days} days are archived on Sundays`,
    },
    {
      name: 'keep',
      value: kept.length === 0 ? 'none' : kept.map((k) => KIND_WORD[k]).join(','),
      about: 'kinds never archived for going unused',
    },
    {
      name: 'budget',
      value: count(budget.effectiveBudget),
      about: `characters of knowledge per lookup${budget.budget === null ? ' (the default)' : `, default ${count(budget.default)}`}`,
    },
  ];
}

export async function runSettings(opts: SettingsOptions): Promise<SettingsResult> {
  // A wrong name is answered before the sign-in, so the usage needs no app or network.
  if (opts.name !== undefined && (!(SETTING_NAMES as readonly string[]).includes(opts.name) || opts.value === undefined)) {
    throw new ConsoleUsageError(SETTINGS_USAGE);
  }
  const session = await signedInSession(opts.endpoints);
  const read = async (): Promise<SettingLine[]> => {
    const [s, b] = await Promise.all([getBrainSettings(session), getCharBudget(session)]);
    return lines(s, b);
  };
  if (opts.name === undefined) return { settings: await read(), done: null };

  const name = opts.name as SettingName;
  const value = (opts.value ?? '').trim().toLowerCase();
  const wrong = (): never => {
    throw new ConsoleUsageError(SETTINGS_USAGE.split('\n').find((l) => l.includes(`settings ${name} `)) ?? SETTINGS_USAGE);
  };

  switch (name) {
    case 'capture': {
      if (value !== 'manual' && value !== 'hybrid' && value !== 'auto') return wrong();
      await saveBrainSettings(session, { kgAutoMode: value, reviewPolicy: 'high_risk' });
      return { settings: [], done: `Capture is ${value} now: ${CAPTURE_HINT[value]}.` };
    }
    case 'corrections': {
      if (value !== 'on' && value !== 'off') return wrong();
      await saveBrainSettings(session, { learnFromCorrections: value === 'on' });
      return {
        settings: [],
        done: value === 'on' ? 'Harbor learns from your corrections again.' : 'Harbor no longer writes rules from your corrections.',
      };
    }
    case 'retire': {
      if (value === 'never') {
        await saveBrainSettings(session, { unusedRuleRetireDays: null });
        return { settings: [], done: 'Unused rules are no longer archived; they are suggested in Review instead.' };
      }
      const days = Number(value);
      if (days !== 60 && days !== 90 && days !== 180) return wrong();
      const current = await getBrainSettings(session);
      const was = current.unusedRuleRetireDays;
      // Turning it on, or making the window shorter, archives more: say how much first.
      if (was === null || days < was) {
        const preview = await previewRetire(session, days, current.unusedRuleRetireExemptKinds ?? []);
        const what = preview.measured
          ? `${plural(preview.eligibleCount, 'rule')} of ${count(preview.activeRules)} went unused for ${days} days and would be archived next Sunday${preview.eligibleCount > preview.perRunCap ? `, ${count(preview.perRunCap)} a week` : ''}.`
          : `Harbor has not tracked use for ${days} days yet${preview.availableFrom ? `; the first archive can run from ${preview.availableFrom.slice(0, 10)}` : ''}.`;
        (opts.io?.output ?? process.stderr).write(`${what}\n`);
        const go = await confirmed(opts, `Archive rules agents have not used in ${days} days?`, `harbor settings retire ${days}`);
        if (!go) return { settings: [], done: `Left it at ${was === null ? 'never' : `${was} days`}.` };
      }
      await saveBrainSettings(session, { unusedRuleRetireDays: days });
      return { settings: [], done: `Rules agents have not used in ${days} days are archived on Sundays. Undo one: harbor rules restore <id>` };
    }
    case 'keep': {
      const kinds =
        value === 'none' ? [] : value.split(/[\s,]+/).filter(Boolean).map((word) => KIND_BY_WORD.get(word) ?? wrong());
      await saveBrainSettings(session, { unusedRuleRetireExemptKinds: [...new Set(kinds)] });
      return {
        settings: [],
        done: kinds.length === 0 ? 'Every kind can be archived for going unused.' : `Never archived for going unused: ${[...new Set(kinds)].map((k) => KIND_WORD[k]).join(', ')}.`,
      };
    }
    case 'budget': {
      const budget = value === 'default' ? null : Number(value);
      if (budget !== null && (!Number.isInteger(budget) || budget < 500 || budget > 8000)) return wrong();
      await setCharBudget(session, budget);
      return {
        settings: [],
        done: budget === null ? 'Back to the default characters per lookup.' : `Each lookup now sends up to ${count(budget)} characters of knowledge.`,
      };
    }
  }
}

export function renderSettings(result: SettingsResult): string {
  if (result.done !== null) return result.done;
  const width = Math.max(...result.settings.map((s) => s.value.length));
  return [
    ...result.settings.map((s) => `  ${s.name.padEnd(12)} ${s.value.padEnd(width)}   ${s.about}`),
    '',
    'Change one:  harbor settings <name> <value>   (harbor settings help lists the values)',
  ].join('\n');
}
