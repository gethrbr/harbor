/**
 * The open chat's actions, for ⌘K. The Threads page publishes what the open
 * chat is and how to act on it; the palette, which lives in the app shell,
 * reads it and shows a group for that chat. Nothing is published on any other
 * page, so the group shows only on Threads.
 *
 * The page re-renders often (a run streams), so it publishes only when what
 * the palette shows changes; the actions go through a ref and are always the
 * page's latest.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

/** What the palette shows about the open chat. */
export interface ThreadCommandInfo {
  readonly id: string;
  readonly title: string;
  readonly vendor: string;
  /** The chat's folder; null when Harbor does not know it. */
  readonly cwd: string | null;
  readonly pinned: boolean;
  readonly done: boolean;
  /** A fork can start from it: it has a message of yours and the box can send. */
  readonly canFork: boolean;
  /** Another agent can take it over (the box can write to it, nothing running). */
  readonly canSwitch: boolean;
}

/** What the palette can do to it. */
export interface ThreadCommandActions {
  /** A new chat with the same agent, in the same folder. */
  newChat(): void;
  rename(): void;
  pin(): void;
  done(): void;
  /** A new chat carrying this one up to its end. */
  fork(): void;
  /** The next message goes to this agent, carrying the chat. */
  switchAgent(vendor: string): void;
}

export interface ThreadCommands {
  readonly info: ThreadCommandInfo;
  readonly actions: ThreadCommandActions;
}

let current: ThreadCommands | null = null;
const listeners = new Set<() => void>();

function publish(next: ThreadCommands | null): void {
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The open chat's commands, or null off the Threads page or with no chat open. */
export function useThreadCommands(): ThreadCommands | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}

/** The commands now, outside React (tests). */
export function threadCommandsNow(): ThreadCommands | null {
  return current;
}

/** The Threads page publishes its open chat while it is mounted. */
export function usePublishThreadCommands(
  info: ThreadCommandInfo | null,
  actions: ThreadCommandActions,
): void {
  const latest = useRef(actions);
  latest.current = actions;
  const signature = info ? JSON.stringify(info) : "";
  useEffect(() => {
    if (!info) {
      publish(null);
      return;
    }
    publish({
      info,
      actions: {
        newChat: () => latest.current.newChat(),
        rename: () => latest.current.rename(),
        pin: () => latest.current.pin(),
        done: () => latest.current.done(),
        fork: () => latest.current.fork(),
        switchAgent: (vendor) => latest.current.switchAgent(vendor),
      },
    });
    return () => publish(null);
    // `signature` stands for `info`: a new object each render must not republish.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [signature]);
}
