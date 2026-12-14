/**
 * A project's square: its first letter on its own colour (project-looks.ts).
 * It starts each thread row and the chat header, so two chats from different
 * projects never look alike, and it marks each project in Focus.
 */
import { useEffect } from "react";

import { cn } from "@/lib/utils";

import { threadsBridge } from "./model";
import {
  askProjectIcon,
  PROJECT_FILL,
  useProjectColour,
  useProjectIcon,
} from "./project-looks";

/** The letter a project shows: its first letter or digit, upper case. */
export function projectLetter(project: string): string {
  const first = /[\p{L}\p{N}]/u.exec(project)?.[0] ?? project.slice(0, 1);
  return first.toUpperCase();
}

export function ProjectMark({
  project,
  cwd = null,
  size = 16,
  className,
}: {
  project: string;
  /** A folder of the project, where its own icon is looked for. */
  cwd?: string | null;
  /** 16 on a row and in the header, 14 in menus. */
  size?: 14 | 16;
  className?: string;
}): React.ReactElement {
  const colour = useProjectColour(project);
  const icon = useProjectIcon(project);
  useEffect(() => {
    askProjectIcon(project, cwd, threadsBridge()?.projectIcon);
  }, [project, cwd]);
  // The project's own icon when its repo ships one (as T3 Code does): a logo
  // is told apart faster than a letter. On a light tile so a dark logo shows
  // in Night too.
  if (icon) {
    return (
      <span
        aria-hidden
        data-project-mark={project}
        className={cn(
          "grid flex-none place-items-center overflow-hidden bg-white",
          size === 16
            ? "size-4 rounded-[4px] p-px"
            : "size-3.5 rounded-[3px] p-px",
          className,
        )}
      >
        <img src={icon} alt="" className="size-full object-contain" />
      </span>
    );
  }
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
