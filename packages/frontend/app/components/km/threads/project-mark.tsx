/**
 * A project's square: its first letter on its own colour (project-looks.ts).
 * It starts each thread row and the chat header, so two chats from different
 * projects never look alike, and it marks each project in Focus.
 */
import { cn } from "@/lib/utils";

import { PROJECT_FILL, useProjectColour } from "./project-looks";

/** The letter a project shows: its first letter or digit, upper case. */
export function projectLetter(project: string): string {
  const first = /[\p{L}\p{N}]/u.exec(project)?.[0] ?? project.slice(0, 1);
  return first.toUpperCase();
}

export function ProjectMark({
  project,
  size = 16,
  className,
}: {
  project: string;
  /** 16 on a row, 14 in the header and menus. */
  size?: 14 | 16;
  className?: string;
}): React.ReactElement {
  const colour = useProjectColour(project);
  return (
    <span
      aria-hidden
      data-project-mark={project}
      className={cn(
        "grid flex-none select-none place-items-center font-semibold leading-none text-white",
        size === 16
          ? "size-4 rounded-[4px] text-[10px]"
          : "size-3.5 rounded-[3px] text-[9px]",
        PROJECT_FILL[colour],
        className,
      )}
    >
      {projectLetter(project)}
    </span>
  );
}
