/**
 * The sidebar's project picker lives in the address (`?project=`), so a link
 * can carry it. Links and tabs that build their own address dropped it, and
 * the picker fell back to All projects on every tab switch (blank-user test,
 * 2026-12-07). Harbor remembers the last pick here and puts it back on any
 * page that arrives without one, until the picker or the page clears it.
 */
import { useEffect, useRef } from "react";

import { useLocation, useNavigate } from "react-router";
import { create } from "zustand";

/** The query key the picker writes. */
export const PROJECT_PARAM = "project";

interface PickedProject {
  /** The project picked, or null for All projects. */
  project: string | null;
  pick: (project: string | null) => void;
}

export const usePickedProject = create<PickedProject>((set) => ({
  project: null,
  pick: (project) => set({ project }),
}));

/** The picked project an address names, or null. */
export function projectIn(search: string): string | null {
  return new URLSearchParams(search).get(PROJECT_PARAM);
}

/**
 * A link that keeps the project picked in `search`: the sidebar's rows and
 * the Knowledge tabs carry it, so clicking the page you are on keeps it too.
 */
export function withProject(to: string, search: string): string {
  const project = projectIn(search);
  if (project === null) return to;
  const [path, query = ""] = to.split("?");
  const params = new URLSearchParams(query);
  params.set(PROJECT_PARAM, project);
  return `${path}?${params.toString()}`;
}

/** Which page an address is: its path and its Knowledge tab (`?type=`). */
function pageOf(pathname: string, params: URLSearchParams): string {
  return `${pathname}?${params.get("type") ?? ""}`;
}

/**
 * Keeps the pick on every page: an address that names a project becomes the
 * pick, and another page's address that names none gets the remembered pick
 * put back, in place. The same page dropping it is a control on that page
 * clearing it (the Graph's "Show every project"), so it clears the pick.
 */
export function useKeepProject(): void {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const last = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(search);
    const here = params.get(PROJECT_PARAM);
    const page = pageOf(pathname, params);
    const samePage = last.current === page;
    last.current = page;
    const { project, pick } = usePickedProject.getState();
    if (here !== null) {
      if (here !== project) pick(here);
      return;
    }
    if (project === null) return;
    if (samePage) {
      pick(null);
      return;
    }
    params.set(PROJECT_PARAM, project);
    void navigate(`${pathname}?${params.toString()}${hash}`, {
      replace: true,
      state,
    });
  }, [pathname, search, hash, state, navigate]);
}
