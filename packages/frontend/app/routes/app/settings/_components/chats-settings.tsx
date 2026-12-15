/**
 * Settings, Chats: how a New chat on the Chats page starts, the editor a
 * chat opens in, what tells you about a run, and what the box keeps.
 *
 * Everything here is kept on this computer (`chat-prefs.ts`), and every
 * change applies the moment it is made, like the box's own pickers. The
 * editor is the desktop app's one choice ("Open files in" under Coding
 * agents), so the two pages always agree.
 */
import { toast } from "sonner";

import { EditorSelect } from "@/components/account/local-agents-settings";
import { useEditors } from "@/components/km/open-file";
import {
  type ChatPrefs,
  DEFAULT_AGENT_CHOICES,
  NOTIFY_WHEN,
  type NotifyWhen,
  useChatPrefs,
} from "@/components/km/threads/chat-prefs";
import { MODE_WORDS, modesFor } from "@/components/km/threads/composer";
import {
  effortsFor,
  takesEffort,
} from "@/components/km/threads/composer-options";
import { forgetKeptDrafts } from "@/components/km/threads/drafts";
import {
  agentName,
  type RunEffort,
  type RunMode,
} from "@/components/km/threads/model";
import { useAgentCatalog } from "@/components/km/threads/model-picker";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AccountsSettings } from "@/routes/app/settings/_components/accounts-settings";
import { RelaySettings } from "@/routes/app/settings/_components/relay-settings";
import {
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

/** The select's word for "no default: keep what was picked last". */
const LAST_USED = "last";

const EFFORT_NAMES: Record<RunEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** The select value for a mode or effort pref; null is "Last used". */
function optionOf(value: string | null): string {
  return value ?? LAST_USED;
}

/** The prefs a notification switch can change. */
type NoticePref =
  | "notifyOnFinish"
  | "notifyOnError"
  | "notifyOnApproval"
  | "notifySound";

/** One switch in Notifications: its words, and what the toast says after. */
interface NoticeSwitch {
  key: NoticePref;
  label: string;
  description: string;
  on: string;
  off: string;
}

/** The Notifications switches, in the order they show. */
export const NOTICE_SWITCHES: readonly NoticeSwitch[] = [
  {
    key: "notifyOnFinish",
    label: "When an answer finishes",
    description: "The agent is done.",
    on: "You will be told when an answer finishes",
    off: "No notification when an answer finishes",
  },
  {
    key: "notifyOnError",
    label: "When an answer stops with an error",
    description: "The agent could not finish. A run you stop says nothing.",
    on: "You will be told when an answer stops with an error",
    off: "No notification when an answer stops with an error",
  },
  {
    key: "notifyOnApproval",
    label: "When an agent waits for your OK",
    description:
      "The agent needs your OK to go on. The dock badge counts them either way.",
    on: "You will be told when an agent waits for your OK",
    off: "No notification when an agent waits for your OK",
  },
  {
    key: "notifySound",
    label: "Play a sound",
    description: "Off, notifications arrive silently.",
    on: "Notifications play a sound",
    off: "Notifications are silent",
  },
];

/** The "Show them" choices: the select's words, and what the toast says after. */
export const NOTIFY_WHEN_CHOICES: Readonly<
  Record<NotifyWhen, { label: string; said: string }>
> = {
  hidden: {
    label: "When Harbor is out of sight",
    said: "Notifications show only when no Harbor window is on screen",
  },
  away: {
    label: "When you are in another app",
    said: "Notifications show whenever you are in another app",
  },
  always: {
    label: "Always",
    said: "Notifications show even while you are in Harbor",
  },
};

/** The mode shown for `vendor`: Plan first falls back to Look only where it cannot plan. */
export function shownMode(mode: RunMode | null, vendor: string): string {
  if (mode === null) return LAST_USED;
  return modesFor(vendor).includes(mode) ? mode : "ask";
}

/** The Chats settings sections. */
export function ChatsSettings(): React.ReactElement {
  const { prefs, set } = useChatPrefs();
  const catalog = useAgentCatalog();
  const { choice, choose } = useEditors();
  const vendor = prefs.defaultAgent;
  const agent = agentName(vendor);
  const thinks = takesEffort(vendor);

  const change = (next: Partial<ChatPrefs>, said: string): void => {
    set(next);
    toast.success(said);
  };
  const installed = (id: string): boolean =>
    catalog.length === 0 ||
    catalog.some((entry) => entry.vendor === id && entry.installed);

  return (
    <>
      <SettingsSection
        id="new-chat"
        title="New chat"
        description="What a new chat starts with. You can still change each one in the box."
      >
        <SettingsRow
          label="Agent"
          description="The agent a new chat writes to."
          control={(field) => (
            <Select
              value={vendor}
              onValueChange={(next) =>
                change(
                  { defaultAgent: next },
                  `New chats start with ${agentName(next)}`,
                )
              }
            >
              <SelectTrigger {...field} className="w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DEFAULT_AGENT_CHOICES.map((id) => (
                  <SelectItem key={id} value={id}>
                    {installed(id)
                      ? agentName(id)
                      : `${agentName(id)} (not installed)`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <SettingsRow
          label="Mode"
          description={`How much ${agent} may do on its own. Last used keeps the mode you picked last.`}
          control={(field) => (
            <Select
              value={shownMode(prefs.defaultMode, vendor)}
              onValueChange={(next) => {
                const mode = next === LAST_USED ? null : (next as RunMode);
                change(
                  { defaultMode: mode },
                  mode === null
                    ? "New chats keep the mode you picked last"
                    : `New chats start in ${MODE_WORDS[mode].name}`,
                );
              }}
            >
              <SelectTrigger {...field} className="w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={LAST_USED}>Last used</SelectItem>
                {modesFor(vendor).map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {MODE_WORDS[mode].name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <SettingsRow
          label="Effort"
          description={
            thinks
              ? `How hard ${agent} thinks. Last used keeps its last pick, or its own default.`
              : `${agent} takes no effort level.`
          }
          control={(field) => (
            <Select
              value={
                thinks &&
                prefs.defaultEffort !== null &&
                effortsFor(vendor).includes(prefs.defaultEffort)
                  ? optionOf(prefs.defaultEffort)
                  : LAST_USED
              }
              disabled={!thinks}
              onValueChange={(next) => {
                const effort = next === LAST_USED ? null : (next as RunEffort);
                change(
                  { defaultEffort: effort },
                  effort === null
                    ? "New chats keep the effort picked last"
                    : `New chats start on ${EFFORT_NAMES[effort]} effort`,
                );
              }}
            >
              <SelectTrigger {...field} className="w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={LAST_USED}>Last used</SelectItem>
                {effortsFor(vendor).map((effort) => (
                  <SelectItem key={effort} value={effort}>
                    {EFFORT_NAMES[effort]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <SettingsRow
          label="In a new worktree"
          description="Start each new chat in a git folder on its own branch and worktree."
          control={(field) => (
            <Switch
              {...field}
              checked={prefs.worktreeByDefault}
              onCheckedChange={(on) =>
                change(
                  { worktreeByDefault: on },
                  on
                    ? "New chats start in a new worktree"
                    : "New chats start in the folder itself",
                )
              }
            />
          )}
        />
      </SettingsSection>

      {choice && (
        <SettingsSection id="editor" title="Editor">
          <SettingsRow
            label="Open in editor"
            description="Where a chat's files and folder open. The same choice as Open files in, under Coding agents."
            control={(field) => (
              <EditorSelect field={field} choice={choice} choose={choose} />
            )}
          />
        </SettingsSection>
      )}

      <SettingsSection id="titles" title="Titles">
        <SettingsRow
          label="Write chat titles with AI"
          description="Your own agent, on your own login, names each chat in a few words on its cheapest model, once. The chat's words go only to that agent."
          control={(field) => (
            <Switch
              {...field}
              checked={prefs.aiTitles}
              onCheckedChange={(on) =>
                change(
                  { aiTitles: on },
                  on
                    ? "Your agent will title your chats"
                    : "Chats are titled from your first ask",
                )
              }
            />
          )}
        />
      </SettingsSection>

      <RelaySettings />

      <AccountsSettings />

      <SettingsSection
        id="notifications"
        title="Notifications"
        description="A click on one opens its chat."
        footnote="macOS can also turn these off: System Settings, Notifications, Harbor."
      >
        {NOTICE_SWITCHES.map((each) => (
          <SettingsRow
            key={each.key}
            label={each.label}
            description={each.description}
            control={(field) => (
              <Switch
                {...field}
                checked={prefs[each.key]}
                onCheckedChange={(on) =>
                  change({ [each.key]: on }, on ? each.on : each.off)
                }
              />
            )}
          />
        ))}
        <SettingsRow
          label="Show them"
          description="Minimised, hidden, covered by other windows or on another desktop counts as out of sight."
          control={(field) => (
            <Select
              value={prefs.notifyWhen}
              onValueChange={(value) => {
                const when = NOTIFY_WHEN.find((each) => each === value);
                if (!when) return;
                change({ notifyWhen: when }, NOTIFY_WHEN_CHOICES[when].said);
              }}
            >
              <SelectTrigger {...field} className="w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {NOTIFY_WHEN.map((when) => (
                  <SelectItem key={when} value={when}>
                    {NOTIFY_WHEN_CHOICES[when].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </SettingsSection>

      <SettingsSection id="drafts" title="Drafts">
        <SettingsRow
          label="Keep chat drafts"
          description="Unsent words stay in each chat's box after Harbor restarts. Off, they last until Harbor closes."
          control={(field) => (
            <Switch
              {...field}
              checked={prefs.keepDrafts}
              onCheckedChange={(on) => {
                if (!on) forgetKeptDrafts();
                change(
                  { keepDrafts: on },
                  on
                    ? "Drafts are kept"
                    : "Drafts are no longer kept on this computer",
                );
              }}
            />
          )}
        />
      </SettingsSection>
    </>
  );
}
