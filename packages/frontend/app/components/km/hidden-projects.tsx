/**
 * Settings, "Hidden projects": the projects the person removed from Harbor,
 * each with "Bring back" (`harbor projects show`, through the Harbor app).
 * Their folders were never touched. In a plain browser the list lives in the
 * desktop app and in `harbor projects`, and the section says so.
 */
import { Button } from "@/components/ui/button";
import {
  SettingsCommandRow,
  SettingsMessage,
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

import {
  RESTART_HARBOR,
  useBringBack,
  useHiddenProjects,
} from "./project-menu";
import { harborCommand } from "./terminal-line";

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
      {/* Rows straight in the card, 16px in, as every settings row sits:
          a SettingsBlock around them padded the list twice. */}
      {support === "browser" ? (
        <SettingsMessage>
          Open the Harbor app to see them and bring one back.
        </SettingsMessage>
      ) : support === "restart" ? (
        <SettingsMessage>{RESTART_HARBOR}</SettingsMessage>
      ) : error ? (
        <SettingsMessage>{error}</SettingsMessage>
      ) : projects === null ? (
        <SettingsMessage>Reading…</SettingsMessage>
      ) : projects.length === 0 ? (
        <SettingsMessage>
          None. Right-click a project in the sidebar to remove it from Harbor;
          it shows here to bring back.
        </SettingsMessage>
      ) : (
        <ul
          aria-label="Hidden projects"
          className="flex flex-col divide-y divide-border"
        >
          {projects.map((project) => (
            <SettingsRow
              as="li"
              key={project.path}
              label={<span className="block truncate">{project.name}</span>}
              description={
                <span className="block truncate">
                  {shortPath(project.path)}
                  {project.connected ? " · Harbor still on" : ""}
                </span>
              }
              control={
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
              }
            />
          ))}
        </ul>
      )}
      <SettingsCommandRow command={harborCommand("projects")} />
    </SettingsSection>
  );
}
