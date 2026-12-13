/**
 * Finding an agent chat from ⌘K: by its title, the repo and branch it ran on,
 * or the agent that ran it. Pure, so the palette and its tests rank alike.
 */
import { type AgentThread, agentName, threadTitle } from "./threads/model";

/** How many chats the palette shows before anything is typed. */
export const RECENT_CHATS = 5;

/** How many matching chats the palette shows at most. */
export const MATCHED_CHATS = 30;

/** A chat row's value in the palette: tells it apart from a rule or a screen. */
export const CHAT_VALUE_PREFIX = "chat:";

export function chatValue(id: string): string {
  return `${CHAT_VALUE_PREFIX}${id}`;
}

function newestFirst(a: AgentThread, b: AgentThread): number {
  return Date.parse(b.at) - Date.parse(a.at);
}

/** The newest chats, for the palette before anything is typed. */
export function recentChats(
  threads: readonly AgentThread[],
  limit = RECENT_CHATS,
): AgentThread[] {
  return [...threads].sort(newestFirst).slice(0, limit);
}

/** How well one typed word fits a chat: 0 when it fits nowhere. */
function wordScore(word: string, thread: AgentThread): number {
  const title = threadTitle(thread).toLowerCase();
  if (title.startsWith(word)) return 1;
  // At the start of a word inside the title ("login" in "fix the login").
  if (title.split(/[\s/._-]+/).some((part) => part.startsWith(word))) {
    return 0.9;
  }
  if (title.includes(word)) return 0.8;
  const places = [
    thread.repo ?? "",
    thread.branch ?? "",
    agentName(thread.vendor),
    thread.vendor,
  ].map((place) => place.toLowerCase());
  if (places.some((place) => place.startsWith(word))) return 0.7;
  if (places.some((place) => place.includes(word))) return 0.6;
  return 0;
}

/**
 * How well the query fits a chat, from 0 (not at all) to 1. Every word must
 * fit somewhere; the weakest word sets the score, so "harbor login" finds the
 * login chat in harbor and not every harbor chat. A newer chat edges ahead of
 * an older one that fits as well.
 */
export function chatScore(
  thread: AgentThread,
  query: string,
  now: Date,
): number {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;
  let fit = 1;
  for (const word of words) {
    fit = Math.min(fit, wordScore(word, thread));
    if (fit === 0) return 0;
  }
  const ageDays =
    Math.max(0, now.getTime() - Date.parse(thread.at)) / 86_400_000;
  const freshness = Number.isFinite(ageDays) ? 1 / (1 + ageDays) : 0;
  return fit * 0.9 + freshness * 0.1;
}

/**
 * The chats the palette lists: the newest few when nothing is typed, else the
 * ones that fit the query, best first.
 */
export function pickChats(
  threads: readonly AgentThread[],
  query: string,
  now: Date,
): AgentThread[] {
  if (query.trim() === "") return recentChats(threads);
  return threads
    .map((thread) => ({ thread, score: chatScore(thread, query, now) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || newestFirst(a.thread, b.thread))
    .slice(0, MATCHED_CHATS)
    .map((entry) => entry.thread);
}

/** "harbor on main", "harbor", "on main", or null when the chat knows neither. */
export function chatPlace(thread: AgentThread): string | null {
  if (thread.repo && thread.branch) return `${thread.repo} on ${thread.branch}`;
  if (thread.repo) return thread.repo;
  if (thread.branch) return `on ${thread.branch}`;
  return null;
}

/** The new-chat page's address, optionally with the agent picked. */
export function newChatPath(threadsPath: string, vendor?: string): string {
  return vendor
    ? `${threadsPath}?new&agent=${encodeURIComponent(vendor)}`
    : `${threadsPath}?new`;
}

/** A chat's address on the Threads page. */
export function chatPath(threadsPath: string, id: string): string {
  return `${threadsPath}?thread=${encodeURIComponent(id)}`;
}
