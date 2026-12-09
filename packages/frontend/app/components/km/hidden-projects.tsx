/**
 * Settings, "Hidden projects": the projects the person removed from Harbor,
 * each with "Bring back" (`harbor projects show`, through the Harbor app).
 * Their folders were never touched. In a plain browser the list lives in the
 * desktop app and in `harbor projects`, and the section says so.
 */
import { Button } from "@/components/ui/button";
import {
  SettingsBlock,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

import {
  RESTART_HARBOR,
  useBringBack,
  useHiddenProjects,
} from "./project-menu";
import { harborCommand, TerminalLine } from "./terminal-line";

/** `/Users/me/code/x` as `~/code/x`, when the home is known from the path. */
export function shortPath(path: string): string {
  const home = /^\/Users\/[^/]+/.exec(path)?.[0];
  return home === undefined ? path : `~${path.slice(home.length)}`;
}

export function HiddenProjectsSettings(): React.ReactElement {
  const { projects, error, support } = useHiddenProjects();
  const { bringBack, busy } = useBringBack();
  return (
    <SettingsSection
      id="hidden-projects"
      title="Hidden projects"
      description="Projects you removed from Harbor. Nothing in their folders was deleted, and your agents still read their files."
      count={projects && projects.length > 0 ? projects.length : undefined}
    >
      <SettingsBlock>
        {support === "browser" ? (
          <p className="text-xs text-text-tertiary">
            Open the Harbor app to see them and bring one back.
          </p>
        ) : support === "restart" ? (
          <p className="text-xs text-text-tertiary">{RESTART_HARBOR}</p>
        ) : error ? (
          <p className="text-xs text-text-tertiary">{error}</p>
        ) : projects === null ? (
          <p className="text-xs text-text-tertiary">Reading…</p>
        ) : projects.length === 0 ? (
          <p className="text-xs text-text-tertiary">
            None. Right-click a project in the sidebar to remove it from Harbor;
            it shows here to bring back.
          </p>
        ) : (
          <ul
            aria-label="Hidden projects"
            className="flex flex-col divide-y divide-border"
          >
            {projects.map((project) => (
              <li
                key={project.path}
                className="flex items-center justify-between gap-4 py-2 text-sm"
              >
                <span className="min-w-0">
                  <span className="block truncate text-text-primary">
                    {project.name}
                  </span>
                  <span className="block truncate text-xs text-text-tertiary">
                    {shortPath(project.path)}
                    {project.connected ? " · Harbor still on" : ""}
                  </span>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  aria-busy={busy === project.path || undefined}
                  aria-label={`Bring back ${project.name}`}
                  onClick={() => void bringBack(project)}
                >
                  {busy === project.path ? "Bringing back…" : "Bring back"}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <TerminalLine className="mt-3" command={harborCommand("projects")} />
      </SettingsBlock>
    </SettingsSection>
  );
}
