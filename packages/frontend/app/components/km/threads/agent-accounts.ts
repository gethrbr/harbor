/**
 * More than one account per agent, on the page: the accounts the desktop app
 * keeps for Claude Code and Codex (its `agent-accounts.ts`), and which one
 * each chat runs on. A chat's choice is kept in this window's storage; a send
 * reads it at call time (`accountForSend`), so a relay that switches the
 * account and sends at once runs on the new one.
 *
 * The default account is the agent's normal one. Nothing is shown about
 * accounts while an agent has only that one.
 */
import { useEffect, useSyncExternalStore } from "react";

import { agentName, type AgentAccount, threadsBridge } from "./model";

/** The id of an agent's normal account. */
export const DEFAULT_ACCOUNT = "default";

/** The agents that can have more than one account. */
export const ACCOUNT_VENDORS: readonly string[] = ["claude", "codex"];

const CHOSEN_KEY = "harbor.threads.chat-accounts";
/** Chats remembered; the oldest go first past this. */
const CHOSEN_MAX = 500;

let accounts: readonly AgentAccount[] = [];
/** The app has answered with its accounts at least once. */
let known = false;
let loading: Promise<void> | null = null;
let version = 0;
const watchers = new Set<() => void>();

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** The key one reading is kept under: the agent, and the account when it is an added one. */
export function planKey(vendor: string, account?: string | null): string {
  return account && account !== DEFAULT_ACCOUNT
    ? `${vendor}:${account}`
    : vendor;
}

/** A reading's key read back: its agent and account. */
export function fromPlanKey(key: string): { vendor: string; account: string } {
  const at = key.indexOf(":");
  return at < 0
    ? { vendor: key, account: DEFAULT_ACCOUNT }
    : { vendor: key.slice(0, at), account: key.slice(at + 1) };
}

/** One agent's accounts, default first; the default alone when the app keeps none. */
export function accountsOf(
  vendor: string,
  all: readonly AgentAccount[] = accounts,
): AgentAccount[] {
  const mine = all.filter((account) => account.vendor === vendor);
  if (mine.some((account) => account.isDefault)) return mine;
  return [
    { vendor, id: DEFAULT_ACCOUNT, name: "Default", isDefault: true },
    ...mine,
  ];
}

/** True when an agent has more than its default account: only then are accounts shown. */
export function hasSeveral(
  vendor: string,
  all: readonly AgentAccount[] = accounts,
): boolean {
  return accountsOf(vendor, all).length > 1;
}

/** An account's name, "Default" for the normal one or one no longer kept. */
export function accountName(
  vendor: string,
  id: string | null | undefined,
  all: readonly AgentAccount[] = accounts,
): string {
  return (
    accountsOf(vendor, all).find((account) => account.id === id)?.name ??
    "Default"
  );
}

/** "Claude Code (Work)" with several accounts, "Claude Code" with one. */
export function agentAccountLabel(
  vendor: string,
  id: string | null | undefined,
  all: readonly AgentAccount[] = accounts,
): string {
  return hasSeveral(vendor, all)
    ? `${agentName(vendor)} (${accountName(vendor, id, all)})`
    : agentName(vendor);
}

/** Ask the app for its accounts again (after one was added or removed). */
export function reloadAccounts(): Promise<void> {
  const read = threadsBridge()?.agentAccounts;
  if (!read) return Promise.resolve();
  loading = read()
    .then((reply) => {
      accounts = reply.accounts;
      known = true;
      changed();
    })
    // An app that cannot say leaves every agent on its default account.
    .catch(() => {
      loading = null;
    });
  return loading;
}

function loadOnce(): void {
  if (loading) return;
  void reloadAccounts();
}

/** Every account the app keeps, re-rendering when the list changes. */
export function useAgentAccounts(): readonly AgentAccount[] {
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  useEffect(loadOnce, []);
  return accounts;
}

/** For tests: the accounts as the app would answer, and no chat choices. */
export function setAccountsForTest(next: readonly AgentAccount[]): void {
  accounts = next;
  known = true;
  loading = Promise.resolve();
  changed();
}

/** For tests: forget the accounts and every chat's choice. */
export function resetAccounts(): void {
  accounts = [];
  known = false;
  loading = null;
  try {
    window.localStorage.removeItem(CHOSEN_KEY);
  } catch {
    // No storage: nothing to forget.
  }
  changed();
}

interface Chosen {
  vendor: string;
  account: string;
}

function readChosen(): Record<string, Chosen> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(CHOSEN_KEY) ?? "{}",
    );
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: Record<string, Chosen> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value !== "object" || value === null) continue;
      const { vendor, account } = value as Record<string, unknown>;
      if (typeof vendor === "string" && typeof account === "string") {
        out[id] = { vendor, account };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeChosen(chosen: Record<string, Chosen>): void {
  const kept = Object.entries(chosen).slice(-CHOSEN_MAX);
  try {
    window.localStorage.setItem(
      CHOSEN_KEY,
      JSON.stringify(Object.fromEntries(kept)),
    );
  } catch {
    // Storage full or off: the chat runs on its default account after a reload.
  }
}

/**
 * The account a chat runs on for `vendor`: the one picked for it while it is
 * still kept, else the default.
 */
export function chatAccount(
  threadId: string | null | undefined,
  vendor: string,
  all: readonly AgentAccount[] = accounts,
): string {
  if (!threadId) return DEFAULT_ACCOUNT;
  const chosen = readChosen()[threadId];
  if (!chosen || chosen.vendor !== vendor) return DEFAULT_ACCOUNT;
  return accountsOf(vendor, all).some(
    (account) => account.id === chosen.account,
  )
    ? chosen.account
    : DEFAULT_ACCOUNT;
}

/** Pick the account a chat runs on from its next message. */
export function setChatAccount(
  threadId: string,
  vendor: string,
  account: string,
): void {
  const chosen = readChosen();
  delete chosen[threadId];
  if (account !== DEFAULT_ACCOUNT) chosen[threadId] = { vendor, account };
  writeChosen(chosen);
  changed();
}

/** A new chat that the agent named with its own id: its account goes with it. */
export function moveChatAccount(from: string, to: string): void {
  if (from === to) return;
  const chosen = readChosen();
  const was = chosen[from];
  if (!was) return;
  delete chosen[from];
  chosen[to] = was;
  writeChosen(chosen);
  changed();
}

/**
 * The account field of a send: the chat's added account, or nothing for the
 * default. Before the app has said which accounts it keeps (just after a
 * reload, or when it could not say), the chat's pick is sent as it is: the app
 * checks it, and says so when the account is gone, rather than the chat
 * running on the default account without a word.
 */
export function accountForSend(
  threadId: string,
  vendor: string,
): { account: string } | Record<string, never> {
  let account = chatAccount(threadId, vendor);
  if (!known) {
    const chosen = readChosen()[threadId];
    if (chosen?.vendor === vendor) account = chosen.account;
  }
  return account === DEFAULT_ACCOUNT ? {} : { account };
}

/** The account a chat runs on, re-rendering when it or the list changes. */
export function useChatAccount(
  threadId: string | null | undefined,
  vendor: string | null | undefined,
): string {
  const all = useAgentAccounts();
  return vendor ? chatAccount(threadId, vendor, all) : DEFAULT_ACCOUNT;
}

/** Why an account call could not be made in this window. */
const OLD_APP =
  "This Harbor is older than accounts. Update Harbor, then add the account again.";

/** Add an account; answers the command that signs in to it. */
export async function addAccount(
  vendor: string,
  name: string,
): Promise<
  | { ok: true; account: AgentAccount; signIn: string }
  | { ok: false; error: string }
> {
  const add = threadsBridge()?.addAgentAccount;
  if (!add) return { ok: false, error: OLD_APP };
  try {
    const reply = await add({ vendor, name });
    if (reply.ok) await reloadAccounts();
    return reply;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Forget an added account. */
export async function removeAccount(
  vendor: string,
  account: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const remove = threadsBridge()?.removeAgentAccount;
  if (!remove) return { ok: false, error: OLD_APP };
  try {
    const reply = await remove({ vendor, account });
    if (reply.ok) await reloadAccounts();
    return reply;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The command that signs in to an account. */
export async function signInCommand(
  vendor: string,
  account: string,
): Promise<{ ok: true; command: string } | { ok: false; error: string }> {
  const ask = threadsBridge()?.agentSignIn;
  if (!ask) return { ok: false, error: OLD_APP };
  try {
    return await ask({ vendor, account });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
