// More than one account per agent: a work and a personal Claude Code or Codex plan,
// each with its own sign-in and its own usage limits, so a chat can run on either and
// the limit relay can move a chat to the other account when one runs out.
//
// Each CLI reads its whole home from one variable, checked against the binaries:
//
// - Claude Code 2.1.337 reads `CLAUDE_CONFIG_DIR` (`process.env.CLAUDE_CONFIG_DIR`) for its
//   config home, keeps its global file `.claude.json` there instead of in HOME, and names
//   its keychain item `Claude Code-credentials-<first 8 hex of sha256(dir)>` when the
//   variable is set, so a second folder is a second sign-in. `claude auth login` signs in.
// - Codex reads `CODEX_HOME` (its own warning names it when the folder is missing; the
//   folder must exist). `auth.json`, `config.toml`, `sessions/` live there. `codex login`
//   signs in.
//
// The default account is the person's normal one: no variable is set and nothing here
// touches `~/.claude` or `~/.codex`. An added account is a folder in the app's own
// `userData` (`agent-accounts/<vendor>/<id>`). In that folder Harbor links back to what
// should stay one across accounts: the chats (`projects`, `sessions`), so a chat started
// on one account resumes on the other and the Threads list keeps reading one place; and
// the settings that carry Harbor's hooks and the person's rules and skills. The sign-in
// files are never linked: they are what makes the account another one.
//
// The list of added accounts is a small JSON file next to the readings (agent-plan.ts).

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The id of an agent's normal account: the one its CLI uses with no variable set. */
export const DEFAULT_ACCOUNT = 'default';

/** What a person calls the default account. */
export const DEFAULT_ACCOUNT_NAME = 'Default';

/** The most accounts added per agent. */
export const MAX_ACCOUNTS = 8;

/** The longest account name. */
export const MAX_ACCOUNT_NAME = 40;

/** One account of one agent, as the page shows it. */
export interface AgentAccount {
  vendor: string;
  /** `default` for the normal one; a short slug for one added here. */
  id: string;
  /** What the person called it: "Work", "Personal". The default one is "Default". */
  name: string;
  /** True for the normal account (no folder of Harbor's). */
  isDefault: boolean;
}

/** Every agent's accounts, default first, for the agents that can have more than one. */
export interface AgentAccountsReply {
  accounts: AgentAccount[];
}

/** Add an account: which agent, and what to call it. */
export interface AddAgentAccountRequest {
  vendor: string;
  name: string;
}

/** Forget an added account, or ask how to sign in to one. */
export interface AgentAccountRef {
  vendor: string;
  account: string;
}

/**
 * An account added, with the command that signs in to it (the page types it into the
 * chat's terminal), or why it could not be added, in plain words.
 */
export type AddAgentAccountReply = { ok: true; account: AgentAccount; signIn: string } | { ok: false; error: string };

/** The command that signs in to an account, or why there is none. */
export type AgentSignInReply = { ok: true; command: string } | { ok: false; error: string };

/** How one agent keeps its home, and what of it stays shared across its accounts. */
interface AccountAgent {
  /** The variable its CLI reads its home from. */
  envName: string;
  /** Its home in HOME when the variable is not set. */
  homeName: string;
  /** What a person calls it. */
  name: string;
  /** Its sign-in command. */
  login: string;
  /** Files and folders of the default home linked into an added one. */
  shared: readonly string[];
}

/** The agents with accounts, by vendor id. */
export const ACCOUNT_AGENTS: Readonly<Record<string, AccountAgent>> = {
  claude: {
    envName: 'CLAUDE_CONFIG_DIR',
    homeName: '.claude',
    name: 'Claude Code',
    login: 'claude auth login',
    shared: ['projects', 'settings.json', 'CLAUDE.md', 'skills', 'agents', 'commands', 'plugins'],
  },
  codex: {
    envName: 'CODEX_HOME',
    homeName: '.codex',
    name: 'Codex',
    login: 'codex login',
    shared: ['sessions', 'archived_sessions', 'config.toml', 'hooks.json', 'AGENTS.md', 'skills', 'prompts', 'rules'],
  },
};

/** True for an agent Harbor can run on more than one account. */
export function hasAccounts(vendor: unknown): vendor is keyof typeof ACCOUNT_AGENTS {
  return typeof vendor === 'string' && Object.hasOwn(ACCOUNT_AGENTS, vendor);
}

/** An account id as the page may send it. */
export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value);
}

/** The agent's normal home: its variable when the person set one, else the folder in HOME. Read at call time. */
export function defaultHome(vendor: string, env: NodeJS.ProcessEnv): string | null {
  const agent = ACCOUNT_AGENTS[vendor];
  if (agent === undefined) return null;
  const set = env[agent.envName]?.trim();
  if (set) return set;
  const home = env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir();
  return join(home, agent.homeName);
}

/** An account's id from its name: lower case letters, digits and dashes. Empty when none are left. */
export function accountSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
}

/** `value` quoted for the shell the terminal runs. */
export function shellQuote(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The one line that runs `command` with the agent's home set to `dir`. */
export function withHomeCommand(envName: string, dir: string, command: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return `$env:${envName}=${shellQuote(dir, platform)}; ${command}`;
  return `${envName}=${shellQuote(dir, platform)} ${command}`;
}

interface KeptAccount {
  vendor: string;
  id: string;
  name: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readKept(value: unknown): KeptAccount | null {
  if (!isObject(value)) return null;
  const { vendor, id, name } = value;
  if (!hasAccounts(vendor) || !isAccountId(id) || id === DEFAULT_ACCOUNT || typeof name !== 'string' || name.trim() === '') return null;
  return { vendor, id, name: name.trim().slice(0, MAX_ACCOUNT_NAME) };
}

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Options for the accounts store. */
export interface AgentAccountsOptions {
  /** The JSON file the added accounts are kept in; null keeps them in memory only. */
  file: string | null;
  /** The folder the added accounts' homes go in (`userData/agent-accounts`). */
  root: string;
  platform?: NodeJS.Platform;
}

/** The accounts added per agent, and each one's home folder in the app's own folder. */
export class AgentAccounts {
  private readonly kept: KeptAccount[] = [];
  private readonly file: string | null;
  private readonly root: string;
  private readonly platform: NodeJS.Platform;

  constructor(options: AgentAccountsOptions) {
    this.file = options.file;
    this.root = options.root;
    this.platform = options.platform ?? process.platform;
    if (this.file === null) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const each of Array.isArray(parsed) ? parsed : []) {
        const account = readKept(each);
        if (account !== null && !this.kept.some((had) => had.vendor === account.vendor && had.id === account.id)) this.kept.push(account);
      }
    } catch {
      // No file yet, or one Harbor cannot read: only the default accounts.
    }
  }

  /** Every agent's accounts: its default one, then the ones added, in the order they were. */
  list(): AgentAccount[] {
    return Object.keys(ACCOUNT_AGENTS).flatMap((vendor) => [
      { vendor, id: DEFAULT_ACCOUNT, name: DEFAULT_ACCOUNT_NAME, isDefault: true },
      ...this.kept.filter((account) => account.vendor === vendor).map((account) => ({ ...account, isDefault: false })),
    ]);
  }

  /** The folder an added account's agent runs with. */
  homeOf(vendor: string, id: string): string {
    return join(this.root, vendor, id);
  }

  /** Add an account to an agent: its folder, its links to what stays shared, and its place in the list. */
  add(request: unknown, env: NodeJS.ProcessEnv): AddAgentAccountReply {
    if (!isObject(request)) return { ok: false, error: 'Harbor could not add the account: the page sent no agent or name.' };
    const { vendor, name: rawName } = request;
    if (!hasAccounts(vendor)) {
      return { ok: false, error: 'Harbor could not add the account: only Claude Code and Codex can have more than one account.' };
    }
    const agent = ACCOUNT_AGENTS[vendor];
    const name = typeof rawName === 'string' ? rawName.trim().replace(/\s+/g, ' ') : '';
    if (name === '') return { ok: false, error: 'Give the account a name, such as Work or Personal.' };
    if (name.length > MAX_ACCOUNT_NAME) return { ok: false, error: `Keep the account name to ${MAX_ACCOUNT_NAME} characters or fewer.` };
    const mine = this.kept.filter((account) => account.vendor === vendor);
    const taken = [DEFAULT_ACCOUNT_NAME, ...mine.map((account) => account.name)].some((had) => had.toLowerCase() === name.toLowerCase());
    if (taken) return { ok: false, error: `${agent.name} already has an account called ${name}. Pick another name.` };
    if (mine.length >= MAX_ACCOUNTS) {
      return { ok: false, error: `${agent.name} has ${MAX_ACCOUNTS} accounts in Harbor already. Remove one first.` };
    }
    const id = this.freeId(vendor, accountSlug(name));
    const home = this.homeOf(vendor, id);
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      this.linkShared(vendor, home, env);
      if (vendor === 'claude') copyClaudeServers(defaultHome(vendor, env), env, home);
    } catch (err) {
      return {
        ok: false,
        error: `Harbor could not make a folder for the account in ${home}: ${err instanceof Error ? err.message : String(err)}. Check the disk has room, then try again.`,
      };
    }
    const account: KeptAccount = { vendor, id, name };
    this.kept.push(account);
    const saved = this.save();
    if (saved !== null) {
      this.kept.pop();
      return { ok: false, error: `Harbor could not save the account list: ${saved}. Check the disk has room, then try again.` };
    }
    return { ok: true, account: { ...account, isDefault: false }, signIn: this.signInLine(vendor, id) };
  }

  /** Forget an added account and remove its folder. Its sign-in stays in the keychain until signed out. */
  remove(request: unknown): { ok: true } | { ok: false; error: string } {
    const ref = refOf(request);
    if (ref === null) return { ok: false, error: 'Harbor could not remove the account: the page did not say which one.' };
    if (ref.account === DEFAULT_ACCOUNT) {
      return { ok: false, error: 'The default account is the one the agent uses on its own, so Harbor cannot remove it.' };
    }
    const at = this.kept.findIndex((account) => account.vendor === ref.vendor && account.id === ref.account);
    if (at < 0) return { ok: true };
    const [gone] = this.kept.splice(at, 1);
    const saved = this.save();
    if (saved !== null && gone !== undefined) {
      this.kept.splice(at, 0, gone);
      return { ok: false, error: `Harbor could not save the account list: ${saved}. Try again.` };
    }
    try {
      // Links inside are removed as links: what they point at stays.
      rmSync(this.homeOf(ref.vendor, ref.account), { recursive: true, force: true });
    } catch {
      // The account is forgotten; a folder left behind holds nothing Harbor reads.
    }
    return { ok: true };
  }

  /**
   * The environment a run on this account gets: the agent's home variable set to the
   * account's folder, its shared links made again when one was missing. The default
   * account runs on `env` as it is.
   */
  envFor(vendor: string, account: unknown, env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv } | { error: string } {
    if (account === undefined || account === null || account === DEFAULT_ACCOUNT) return { env };
    const agent = ACCOUNT_AGENTS[vendor];
    if (agent === undefined) return { error: `Harbor runs only Claude Code and Codex on another account. Pick the default account for this chat.` };
    const kept = isAccountId(account) ? this.kept.find((each) => each.vendor === vendor && each.id === account) : undefined;
    if (kept === undefined) {
      return { error: `That ${agent.name} account is no longer in Harbor, so nothing was sent. Pick another account for this chat and send again.` };
    }
    const home = this.homeOf(vendor, kept.id);
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      this.linkShared(vendor, home, env);
    } catch (err) {
      return {
        error: `Harbor could not open the folder of your ${agent.name} account ${kept.name} (${home}): ${err instanceof Error ? err.message : String(err)}. Check the disk, then send again.`,
      };
    }
    return { env: { ...env, [agent.envName]: home } };
  }

  /** The command that signs in to an account, for the chat's terminal. */
  signIn(request: unknown): AgentSignInReply {
    const ref = refOf(request);
    if (ref === null) return { ok: false, error: 'Harbor could not tell which account to sign in to.' };
    if (ref.account !== DEFAULT_ACCOUNT && !this.kept.some((each) => each.vendor === ref.vendor && each.id === ref.account)) {
      return { ok: false, error: 'That account is no longer in Harbor. Add it again to sign in.' };
    }
    return { ok: true, command: this.signInLine(ref.vendor, ref.account) };
  }

  private signInLine(vendor: string, id: string): string {
    const agent = ACCOUNT_AGENTS[vendor];
    if (agent === undefined) return '';
    if (id === DEFAULT_ACCOUNT) return agent.login;
    return withHomeCommand(agent.envName, this.homeOf(vendor, id), agent.login, this.platform);
  }

  private freeId(vendor: string, slug: string): string {
    const base = slug === '' || slug === DEFAULT_ACCOUNT ? 'account' : slug;
    const used = new Set(this.kept.filter((account) => account.vendor === vendor).map((account) => account.id));
    if (!used.has(base)) return base;
    for (let n = 2; ; n += 1) {
      const id = `${base}-${n}`;
      if (!used.has(id)) return id;
    }
  }

  /** Link what stays one across accounts from the default home, where it is there and not linked yet. */
  private linkShared(vendor: string, home: string, env: NodeJS.ProcessEnv): void {
    const agent = ACCOUNT_AGENTS[vendor];
    const from = defaultHome(vendor, env);
    if (agent === undefined || from === null) return;
    for (const name of agent.shared) {
      const target = join(from, name);
      const link = join(home, name);
      if (!existsSync(target) || isThere(link)) continue;
      try {
        const isDir = lstatSync(target).isDirectory();
        // Windows links a folder as a junction, which needs no admin; a file is left out there.
        if (this.platform === 'win32' && !isDir) continue;
        symlinkSync(target, link, this.platform === 'win32' ? 'junction' : isDir ? 'dir' : 'file');
      } catch {
        // One link that cannot be made leaves that part per account; the run still goes.
      }
    }
  }

  /** Write the list; null when written, else why not. */
  private save(): string | null {
    if (this.file === null) return null;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const next = `${this.file}.next`;
      writeFileSync(next, `${JSON.stringify(this.kept, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(next, this.file);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}

function refOf(request: unknown): AgentAccountRef | null {
  if (!isObject(request)) return null;
  const { vendor, account } = request;
  if (!hasAccounts(vendor) || !isAccountId(account)) return null;
  return { vendor, account };
}

/**
 * Claude Code keeps the person's own MCP servers in its global file, which is per
 * account: a new account starts with the default one's servers (Harbor's among them),
 * so Harbor's memory tools are there on both. Nothing else of that file is copied: it
 * also says who is signed in.
 */
function copyClaudeServers(defaultDir: string | null, env: NodeJS.ProcessEnv, home: string): void {
  if (defaultDir === null) return;
  // With no variable set the global file sits in HOME, else in the set folder.
  const set = env[ACCOUNT_AGENTS['claude']?.envName ?? '']?.trim();
  const source = set ? join(defaultDir, '.claude.json') : join(dirname(defaultDir), '.claude.json');
  let servers: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
    servers = isObject(parsed) ? parsed['mcpServers'] : undefined;
  } catch {
    return;
  }
  if (!isObject(servers) || Object.keys(servers).length === 0) return;
  const target = join(home, '.claude.json');
  if (isThere(target)) return;
  writeFileSync(target, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}
