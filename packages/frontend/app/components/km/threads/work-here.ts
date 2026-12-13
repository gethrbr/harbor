/**
 * Harbor's how-tos and the agent's skills that reach one chat's folder, for
 * the Memory panel, the composer's `/howto` and the "Harbor saved how-to"
 * line. Read from the lists the app already holds: the how-tos
 * (`useHowTos`), the repo bindings that put a repo in a Space
 * (`useRepoBindings`), the knowledge summary's projects and the skills
 * (`useSkills`). No new request.
 *
 * A how-to belongs to one Space, and an agent gets the how-tos of the Space
 * its repo is bound to (the same ladder `harbor_get_knowledge` climbs). With
 * no binding, a workspace whose how-tos all sit in one Space still gets those:
 * that is the ladder's "single Space" step.
 */
import { useMemo } from "react";

import { useSkills, useSummary } from "@/components/km/api";
import { skillIsOn } from "@/components/km/skills";
import { type HowToSummary, useHowTos } from "@/lib/api/how-tos";
import type { AgentId, SkillView } from "@/lib/api/knowledge-contract";
import { type RepoBindingRow, useRepoBindings } from "@/lib/api/repo-bindings";

/** A how-to an agent can open in this chat's folder. */
export interface HowToHere {
  id: string;
  title: string;
  /** When an agent should open it, in one line. */
  whenToUse: string;
}

/** The folder's last part: Harbor names a project by its folder. */
export function folderName(folder: string | null): string | null {
  return folder?.split("/").filter(Boolean).pop() ?? null;
}

/** A remote's last part, without `.git`, lower case. */
function remoteName(originUrl: string): string {
  const last = originUrl.replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  return last.replace(/\.git$/i, "").toLowerCase();
}

/**
 * The binding of the chat's repo: by the folder's name first, then by the
 * repo's name, since a folder (`~/harbor`) often differs from its remote
 * (`harbor-cloud`). Null when neither names a bound repo.
 */
export function bindingFor(
  bindings: readonly RepoBindingRow[],
  folder: string | null,
  repo: string | null,
): RepoBindingRow | null {
  const names = [folderName(folder), repo]
    .filter((name): name is string => !!name)
    .map((name) => name.toLowerCase());
  for (const name of names) {
    const found = bindings.find(
      (row) =>
        row.displayName?.toLowerCase() === name ||
        remoteName(row.originUrl) === name,
    );
    if (found) return found;
  }
  return null;
}

/**
 * The live how-tos an agent gets in a repo bound to `spaceId`, most used
 * first. With no Space known, the how-tos only when they all sit in one Space.
 */
export function howTosHere(
  howTos: readonly HowToSummary[],
  spaceId: string | null,
): HowToHere[] {
  const live = howTos.filter((howTo) => howTo.status === "ACTIVE");
  let here: HowToSummary[];
  if (spaceId !== null) {
    here = live.filter(
      (howTo) => howTo.spaceId === spaceId || howTo.spaceId === null,
    );
  } else {
    const spaces = new Set(live.map((howTo) => howTo.spaceId));
    here = spaces.size <= 1 ? live : [];
  }
  return [...here]
    .sort(
      (a, b) =>
        b.citedCount - a.citedCount ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.title.localeCompare(b.title),
    )
    .map(({ id, title, whenToUse }) => ({ id, title, whenToUse }));
}

/** The how-tos that reach this chat's folder; empty while unknown. */
export function useHowTosHere(
  folder: string | null,
  repo: string | null,
): HowToHere[] {
  const howTos = useHowTos();
  const bindings = useRepoBindings();
  return useMemo(() => {
    if (!howTos.data) return [];
    const binding = bindingFor(bindings.data ?? [], folder, repo);
    return howTosHere(howTos.data, binding?.spaceId ?? null);
  }, [howTos.data, bindings.data, folder, repo]);
}

/**
 * The page of a how-to the agent saved, by its title (titles are one page
 * per Space, so the first live match is it); null when the list does not have it.
 */
export function savedHowToId(
  howTos: readonly HowToSummary[],
  title: string,
): string | null {
  const key = title.trim().toLowerCase();
  const found =
    howTos.find(
      (howTo) =>
        howTo.status === "ACTIVE" && howTo.title.trim().toLowerCase() === key,
    ) ?? howTos.find((howTo) => howTo.title.trim().toLowerCase() === key);
  return found?.id ?? null;
}

/**
 * The words `/howto` puts in the box: a short ask to follow the page, by its
 * name, which is how the agent opens it.
 */
export function howToInstruction(title: string): string {
  return `Follow Harbor's how-to "${title}": open it first, then do its steps.`;
}

/**
 * The skills `agent` has in project `repoId` (or everywhere): its own, a
 * plugin's, Harbor's. One row per name, turned-off ones and the agent's
 * built-ins left out, most used first.
 */
export function skillsHere(
  skills: readonly SkillView[],
  agent: AgentId,
  repoId: string | null,
): SkillView[] {
  const seen = new Set<string>();
  return skills
    .filter(
      (skill) =>
        skill.agent === agent &&
        skill.source !== "built-in" &&
        (skill.repoId === null || skill.repoId === repoId) &&
        skillIsOn(skill),
    )
    .sort(
      (a, b) =>
        (b.uses30 ?? 0) - (a.uses30 ?? 0) ||
        // The project's own before the ones for every project.
        (a.repoId === null ? 1 : 0) - (b.repoId === null ? 1 : 0) ||
        a.name.localeCompare(b.name),
    )
    .filter((skill) => {
      if (seen.has(skill.name)) return false;
      seen.add(skill.name);
      return true;
    });
}

/** The project's id in the knowledge summary for a folder; null when it is not one. */
export function useProjectId(folder: string | null): string | null {
  const summary = useSummary();
  return useMemo(() => {
    const name = folderName(folder);
    if (!name || !summary.data) return null;
    return summary.data.repos.find((repo) => repo.name === name)?.id ?? null;
  }, [folder, summary.data]);
}

/** The skills `agent` has in this chat's folder; empty while unknown. */
export function useSkillsHere(
  folder: string | null,
  agent: AgentId | null,
): { skills: SkillView[]; repoId: string | null } {
  const all = useSkills();
  const repoId = useProjectId(folder);
  const skills = useMemo(
    () => (agent && all.data ? skillsHere(all.data, agent, repoId) : []),
    [all.data, agent, repoId],
  );
  return { skills, repoId };
}
