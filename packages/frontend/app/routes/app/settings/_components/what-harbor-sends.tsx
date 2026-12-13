/**
 * Settings, Coding agents: every call Harbor makes off this computer, when, to whom, and
 * how to turn it off. The README's "What Harbor sends" says the same; change both.
 *
 * Read-only on purpose: the one switch (the usage count) sits in its own section above,
 * and the rest are environment settings or things the person starts.
 */
import {
  SettingsCode as Code,
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

/** One call off this computer. `off` is how to stop it, in plain words. */
export interface OutboundCall {
  id: string;
  label: string;
  what: string;
  off: React.ReactNode;
}

const ENV_FILE = "~/.harbor/local/harbor.env";

export const OUTBOUND_CALLS: readonly OutboundCall[] = [
  {
    id: "usage-count",
    label: "Usage count",
    what: "Off unless you turn it on. Then once a week to PostHog: a random id, the Harbor version and OS, which agents are connected, and how many sessions Harbor helped.",
    off: (
      <>
        The switch above, or <Code>harbor telemetry off</Code>.
      </>
    ),
  },
  {
    id: "update-check",
    label: "Update check",
    what: "Once a day, asks the npm registry for the newest Harbor version number. It sends nothing about you, but npm sees your IP address.",
    off: (
      <>
        Set <Code>HARBOR_UPDATE_CHECK=off</Code> (or <Code>DO_NOT_TRACK=1</Code>
        ) in your shell profile.
      </>
    ),
  },
  {
    id: "ai-keys",
    label: "AI keys",
    what: "Only if an OpenAI or Anthropic key is saved, by harbor local keys or by saying yes when harbor local finds one in your shell: text from uploaded documents and your corrections goes to that company to draft rules.",
    off: (
      <>
        Empty the key in <Code>{ENV_FILE}</Code>, then run{" "}
        <Code>harbor local stop</Code> and <Code>harbor local</Code>.
      </>
    ),
  },
  {
    id: "websites",
    label: "Websites you imported",
    what: "Once a day, Harbor reads each site you added again, to keep its rules current.",
    off: (
      <>
        Remove the site, or add <Code>HARBOR_BACKGROUND_JOBS=off</Code> to{" "}
        <Code>{ENV_FILE}</Code>, then run <Code>harbor local stop</Code> and{" "}
        <Code>harbor local</Code>.
      </>
    ),
  },
  {
    id: "you-start",
    label: "Things you start",
    what: "Installing or updating Harbor (npm, and its spreadsheet reader from cdn.sheetjs.com), harbor app (GitHub), harbor local --docker (the Docker image), and Push or Open pull request on a thread (your git remote and GitHub).",
    off: "Only when you run them.",
  },
];

export function WhatHarborSends(): React.ReactElement {
  return (
    <SettingsSection
      id="what-harbor-sends"
      title="What Harbor sends"
      description="Your prompts, code, rules and database stay on this computer. These are the only calls Harbor makes to other computers."
    >
      {OUTBOUND_CALLS.map((call) => (
        <SettingsRow
          key={call.id}
          label={call.label}
          description={
            <div className="flex flex-col gap-1">
              <p>{call.what}</p>
              <p>
                <span className="text-text-secondary">Turn off: </span>
                {call.off}
              </p>
            </div>
          }
        />
      ))}
      <SettingsRow
        label="Reading text in images"
        description="Nothing is sent. The English text data Harbor reads images with is installed with the app."
      />
      <SettingsRow
        label="Your agents' sign-in"
        description="Harbor checks only which kind of sign-in each agent uses (your plan or an API key), to label what a chat cost. It never sends anything about your sign-in."
      />
    </SettingsSection>
  );
}
