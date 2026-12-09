/**
 * Work outside a repo, on Settings › Spaces.
 *
 * Which Space, if any, receives agent sessions that run in a folder that isn't
 * a git repo with a remote. Off by default. This is the one place it is
 * changed; other pages only say where it goes and link here.
 *
 * The "How it works" lines follow the Select, so the reader sees what each choice
 * does before picking it. Saves on change; a failed read shows an error, not Off.
 */
import { useEffect, useState } from "react";

import { useLocation } from "react-router";
import { toast } from "sonner";

import { LoadError } from "@/components/shared/load-error";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import {
  useOutsideRepos,
  useSetOutsideRepos,
  type OutsideReposSetting,
} from "@/lib/api/outside-repos";
import { OUTSIDE_REPOS_OFF } from "@/lib/edition-copy";
import {
  SettingsRow,
  SettingsSection,
  SettingsSkeleton,
} from "@/routes/app/settings/_components/settings-primitives";

/** The Select's value for Off. Space ids are cuids, so none is this. */
const OFF = "off";

/** The anchor `OUTSIDE_REPOS_SETTINGS_PATH` lands on. */
const SECTION_ID = "outside-repos";
const TITLE = "Work outside a repo";
const DESCRIPTION =
  "Where your agents' work goes when they run in a folder that isn't a git repo with a remote, like a scratch folder, a notebook or a training run.";

interface SpaceOption {
  id: string;
  name: string;
  icon: string | null;
}

export function OutsideReposSection({
  inPane = false,
}: {
  /**
   * Drawn in the Spaces page's side pane: the pane's head names it, so the
   * section draws no title, line or card of its own.
   */
  inPane?: boolean;
} = {}): React.ReactElement {
  const { data: setting, isError, refetch, isFetching } = useOutsideRepos();
  // The TREE's Spaces, as the list below this section reads them: someone with manage rights
  // is not always in every Space, and the store lists only those.
  const { data: tree } = useKnowledgeTree();
  const setOutsideRepos = useSetOutsideRepos();
  // The value an in-flight save has promised; `undefined` follows the server.
  const [pending, setPending] = useState<string | undefined>(undefined);
  const { hash } = useLocation();
  const loaded = setting !== undefined;

  // Get started and the Repos page link here by `#outside-repos`. The app does
  // not scroll to a hash by itself, and the section only has its height once
  // the read answers, so scroll then.
  useEffect(() => {
    if (!loaded || hash !== `#${SECTION_ID}`) return;
    document
      .getElementById(SECTION_ID)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [loaded, hash]);

  if (!setting) {
    return isError ? (
      <SettingsSection
        id={SECTION_ID}
        title={inPane ? undefined : TITLE}
        description={inPane ? undefined : DESCRIPTION}
        bare={inPane}
      >
        <LoadError
          bare
          what="where work outside a repo goes"
          onRetry={() => refetch()}
          retrying={isFetching}
        />
      </SettingsSection>
    ) : (
      <SettingsSkeleton sections={[{ titled: true, rows: 2 }]} />
    );
  }

  const spaces = spaceOptions(tree?.spaces ?? [], setting);
  const value = pending ?? setting.spaceId ?? OFF;
  const chosen = spaces.find((space) => space.id === value) ?? null;

  const choose = async (next: string): Promise<void> => {
    if (next === value) return;
    setPending(next);
    try {
      const saved = await setOutsideRepos.mutateAsync(
        next === OFF ? null : next,
      );
      toast.success(
        saved.space
          ? `Work outside a repo now goes to ${saved.space.name}. Each person runs harbor update once to get it.`
          : "Work outside a repo is off. Harbor sends nothing from those folders.",
      );
    } catch {
      // The hook's toast says why; clearing the promise below puts the
      // Select back on the server's value.
    } finally {
      // Only this save's promise: a later pick still in flight keeps its own.
      setPending((current) => (current === next ? undefined : current));
    }
  };

  return (
    <SettingsSection
      id={SECTION_ID}
      title={inPane ? undefined : TITLE}
      description={inPane ? undefined : DESCRIPTION}
      bare={inPane}
    >
      <SettingsRow
        label="Goes to"
        control={(field) => (
          <Select value={value} onValueChange={(next) => void choose(next)}>
            <SelectTrigger {...field} className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={OFF}>Off</SelectItem>
              {spaces.map((space) => (
                <SelectItem key={space.id} value={space.id}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span aria-hidden className="leading-none">
                      {space.icon ?? "◆"}
                    </span>
                    <span className="truncate">{space.name}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        label="How it works"
        description={<HowItWorks space={chosen?.name ?? null} />}
      />
    </SettingsSection>
  );
}

/**
 * The tree's Spaces, plus the saved one when the tree does not have it yet
 * (still loading, or failed): the trigger must be able to name what is in
 * force rather than go blank.
 */
function spaceOptions(
  spaces: SpaceOption[],
  setting: OutsideReposSetting,
): SpaceOption[] {
  const saved = setting.space;
  if (!saved || spaces.some((space) => space.id === saved.id)) return spaces;
  return [saved, ...spaces];
}

function HowItWorks({ space }: { space: string | null }): React.ReactElement {
  return (
    <div className="flex flex-col gap-1">
      {space === null ? (
        <p>{OUTSIDE_REPOS_OFF}</p>
      ) : (
        <>
          <p>
            Agents in these folders get the {space} Space&apos;s rules, and what
            they learn is saved to {space}.
          </p>
          <p>
            Repos with a remote stay off until someone runs{" "}
            <code className="font-mono">harbor bind</code> in them.
          </p>
          <p>
            An agent started directly in someone&apos;s home folder stays off.
            Folders inside it count.
          </p>
        </>
      )}
      {space !== null ? (
        <p>
          Anyone can turn it off on their own machine by running{" "}
          <code className="font-mono">harbor off</code> in such a folder.
        </p>
      ) : null}
      {/* A machine on an older CLI never asks for this setting, so the
          10 minutes only holds after one update. */}
      <p>
        Each person runs <code className="font-mono">harbor update</code> once
        to get this. After that, changes reach their machine within 10 minutes.
      </p>
    </div>
  );
}
