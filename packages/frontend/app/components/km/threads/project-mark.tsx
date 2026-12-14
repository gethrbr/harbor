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
  /** 16 on a row and in the header, 14 in menus. */
  size?: 14 | 16;
  className?: string;
}): React.ReactElement {
  const colour = useProjectColour(project);
  // Drawn as SVG so the letter sits on the square's true centre: as text in a
  // box, the font's ascent pushed a small capital low (founder, 12-14).
  return (
    <svg
      aria-hidden
      data-project-mark={project}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={cn("flex-none select-none", className)}
    >
      <rect width="16" height="16" rx="4" className={PROJECT_FILL[colour]} />
      <text
        x="8"
        y="8"
        dy="0.35em"
        textAnchor="middle"
        fontSize="10"
        fontWeight="600"
        className="fill-white"
      >
        {projectLetter(project)}
      </text>
    </svg>
  );
}
