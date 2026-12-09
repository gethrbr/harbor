// `harbor guardrails add | edit | library | suggestions | dismiss | servers`:
// the rest of the app's Guardrails page in the terminal. The server is mocked at console-api.js and the
// knowledge reads, as console-pages.test.ts does for the list.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApprovedServers, Guardrail, LibraryEntry } from '../console-api.js';
import type { RanAgainstRule } from '../knowledge/app-reads.js';
import type { Finding } from '../knowledge/contract.js';

const ENDPOINTS = {
  apiUrl: 'http://localhost:4240/v1',
  mcpUrl: 'http://localhost:4241/mcp',
  webUrl: 'http://localhost:4240',
};
const SESSION = { apiUrl: ENDPOINTS.apiUrl, token: 't', workspaceId: 'w', webUrl: ENDPOINTS.webUrl };

const seam = vi.hoisted(() => ({
  listGuardrails: vi.fn(),
  setGuardrailMode: vi.fn(),
  createGuardrail: vi.fn(),
  updateGuardrail: vi.fn(),
  guardrailLibrary: vi.fn(),
  guardrailSuggestions: vi.fn(),
  acceptGuardrails: vi.fn(),
  dismissGuardrailSuggestion: vi.fn(),
  approvedServers: vi.fn(),
  editApprovedServers: vi.fn(),
  decide: vi.fn(),
  reportApplied: vi.fn(),
  ranAgainstRules: vi.fn(),
}));

vi.mock('../console-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../console-api.js')>()),
  signedInSession: vi.fn(async () => SESSION),
  listGuardrails: seam.listGuardrails,
  setGuardrailMode: seam.setGuardrailMode,
  createGuardrail: seam.createGuardrail,
  updateGuardrail: seam.updateGuardrail,
  guardrailLibrary: seam.guardrailLibrary,
  guardrailSuggestions: seam.guardrailSuggestions,
  acceptGuardrails: seam.acceptGuardrails,
  dismissGuardrailSuggestion: seam.dismissGuardrailSuggestion,
  approvedServers: seam.approvedServers,
  editApprovedServers: seam.editApprovedServers,
}));
vi.mock('../knowledge/app-api.js', () => ({ decide: seam.decide, reportApplied: seam.reportApplied }));
vi.mock('../knowledge/app-reads.js', () => ({ ranAgainstRules: seam.ranAgainstRules }));
// The list path reads Spaces; these actions must not need them.
vi.mock('../api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.js')>()),
  listSpaces: vi.fn(async () => []),
}));

beforeEach(() => {
  for (const fn of Object.values(seam)) fn.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const guard = (id: string, title: string, mode: Guardrail['mode'], matcher: Guardrail['matcher']): Guardrail => ({
  id,
  title,
  mode,
  spaceId: null,
  matcher,
});

type GuardOpts = Partial<{ because: string }>;

async function guardrails(action: string, args: string[] = [], extra: GuardOpts = {}) {
  const { runGuardrails, renderGuardrails } = await import('../commands/guardrails.js');
  const result = await runGuardrails({
    endpoints: ENDPOINTS,
    action: action as Parameters<typeof runGuardrails>[0]['action'],
    args,
    interactive: false,
    yes: false,
    ...extra,
  });
  return { result, out: renderGuardrails(result) };
}

describe('harbor guardrails add', () => {
  it('a typed command goes to the server as typed, watching first, told plainly', async () => {
    seam.createGuardrail.mockResolvedValue(guard('g_000001abcdef', 'Do not run git push --force.', 'OBSERVE', { id: 'k' }));
    const { result, out } = await guardrails('add', ['git push --force']);
    expect(seam.createGuardrail).toHaveBeenCalledWith(SESSION, {
      command: 'git push --force',
      title: 'Do not run git push --force.',
    });
    expect(seam.setGuardrailMode).not.toHaveBeenCalled();
    expect(out).toBe(
      'Watching git push --force: it counts what it would catch and stops nothing. To stop it: harbor guardrails mode abcdef block'
    );
    expect(result.guardrail).toEqual({ id: 'g_000001abcdef', title: 'Do not run git push --force.', mode: 'OBSERVE' });
  });

  it('a mode word stops it at once, through the same mode route, with --because as what the agent reads', async () => {
    seam.createGuardrail.mockResolvedValue(guard('g_000001abcdef', 'Use --force-with-lease', 'OBSERVE', { id: 'k' }));
    const { out } = await guardrails('add', ['git push -f', 'Block'], { because: 'Use --force-with-lease' });
    expect(seam.createGuardrail.mock.calls[0]![1]).toEqual({ command: 'git push -f', title: 'Use --force-with-lease' });
    expect(seam.setGuardrailMode).toHaveBeenCalledWith(SESSION, 'g_000001abcdef', 'BLOCK');
    expect(out).toContain('git push -f now blocks.');
    expect(out).toContain('Undo: harbor guardrails rm abcdef');
  });

  // `observe` is the third mode word: the same rule as no word, and as add
  // then `mode <id> observe` (it is created watching, so no mode call).
  it('observe makes it watch only, exactly as adding with no mode does', async () => {
    seam.createGuardrail.mockResolvedValue(guard('g_000001abcdef', 'Do not run git push --force.', 'OBSERVE', { id: 'k' }));
    const watched = await guardrails('add', ['git push --force', 'observe']);
    const sent = seam.createGuardrail.mock.calls[0];
    expect(seam.setGuardrailMode).not.toHaveBeenCalled();
    seam.createGuardrail.mockClear();
    const plain = await guardrails('add', ['git push --force']);
    expect(seam.createGuardrail.mock.calls[0]).toEqual(sent);
    expect(seam.setGuardrailMode).not.toHaveBeenCalled();
    expect(watched.out).toBe(plain.out);
    expect(watched.result.guardrail).toEqual({ id: 'g_000001abcdef', title: 'Do not run git push --force.', mode: 'OBSERVE' });
  });

  it('refuses a mode that is not one, no command, and an unquoted command', async () => {
    await expect(guardrails('add', ['rm -rf /', 'warn'])).rejects.toThrow('[observe|hold|block]');
    await expect(guardrails('add', [])).rejects.toThrow('harbor guardrails add "<command>"');
    await expect(guardrails('add', ['git', 'push', 'origin'])).rejects.toThrow('Put the command in quotes');
    expect(seam.createGuardrail).not.toHaveBeenCalled();
  });

  it('add matcher takes a file or MCP rule as the page stores it, and says what is missing', async () => {
    await expect(guardrails('add', ['matcher'])).rejects.toThrow('Give the matcher as JSON');
    await expect(guardrails('add', ['matcher', 'nope'])).rejects.toThrow('The matcher is not JSON');
    await expect(guardrails('add', ['matcher', '{"pathGlob":[".env*"]}'])).rejects.toThrow('needs an "id"');
    await expect(guardrails('add', ['matcher', '{"id":"env","pathGlob":[".env*"]}'])).rejects.toThrow('--because');
    seam.createGuardrail.mockResolvedValue(guard('g_00000envenv', 'No .env writes', 'OBSERVE', { id: 'env' }));
    const { out } = await guardrails('add', ['matcher', '{"id":"env","pathGlob":[".env*"]}'], { because: 'No .env writes' });
    expect(seam.createGuardrail.mock.calls[0]![1]).toEqual({
      matcher: { id: 'env', pathGlob: ['.env*'] },
      title: 'No .env writes',
    });
    expect(out).toContain('Watching "No .env writes"');
  });

  it('add from a library id or a suggestion adds it the way the page does, blocking', async () => {
    seam.acceptGuardrails.mockResolvedValue({ created: [{ id: 'g_0000reset1', key: 'git-reset-hard', title: 'No reset --hard' }], missing: [] });
    const { out } = await guardrails('add', ['from', 'git-reset-hard']);
    expect(seam.acceptGuardrails).toHaveBeenCalledWith(SESSION, ['git-reset-hard']);
    expect(out).toBe(`Blocking: "No reset --hard". Agents' hooks pick it up on their next check-in. Undo: harbor guardrails rm reset1`);

    seam.acceptGuardrails.mockResolvedValue({ created: [], missing: ['git-reset-hard'] });
    await expect(guardrails('add', ['from', 'git-reset-hard'])).rejects.toThrow('Nothing to add under "git-reset-hard"');
  });

  const finding = { id: 'finding_abc123', options: [] } as unknown as Finding;
  const ran: RanAgainstRule = {
    finding,
    option: { id: 'block', label: 'Block git add -A', detail: '', suggested: true, changes: [] },
    command: 'git add -A',
    message: "This project's rules say: never git add -A",
    rule: 'Never `git add -A`',
    times: 59,
  };

  it('add from ran:<id> makes the finding\'s own Block choice, so it lands in History', async () => {
    seam.ranAgainstRules.mockResolvedValue([ran]);
    seam.decide.mockResolvedValue({ changes: [] });
    seam.reportApplied.mockResolvedValue({ status: 'done', historyId: 'hist_0000777777' });
    const { result, out } = await guardrails('add', ['from', 'ran:abc123']);
    expect(seam.decide).toHaveBeenCalledWith(SESSION, 'finding_abc123', { optionId: 'block' });
    expect(seam.reportApplied).toHaveBeenCalledWith(SESSION, 'finding_abc123', { ok: true });
    expect(result.historyId).toBe('hist_0000777777');
    expect(out).toBe("Blocking git add -A. Agents' hooks pick it up on their next check-in. Undo: harbor history undo 777777");
  });

  it('a Block that would write files is handed back, and points at harbor needs', async () => {
    seam.ranAgainstRules.mockResolvedValue([ran]);
    seam.decide.mockResolvedValue({ changes: [{ type: 'file-edit', path: '/r/CLAUDE.md', before: 'a', after: 'b' }] });
    seam.reportApplied.mockResolvedValue({ status: 'open', historyId: null });
    await expect(guardrails('add', ['from', 'ran:abc123'])).rejects.toThrow('harbor needs fix abc123 block');
    expect(seam.reportApplied).toHaveBeenCalledWith(SESSION, 'finding_abc123', {
      ok: false,
      error: 'harbor guardrails add writes no files',
    });
  });

  it('an unknown ran: id says where to look', async () => {
    seam.ranAgainstRules.mockResolvedValue([ran]);
    await expect(guardrails('add', ['from', 'ran:zzzz99'])).rejects.toThrow('harbor guardrails suggestions');
    expect(seam.decide).not.toHaveBeenCalled();
  });
});

describe('harbor guardrails edit', () => {
  const force = guard('g_000000ffff11', 'No force push', 'BLOCK', { id: 'git-push-force' });
  const list = guard('g_000000aaaa22', 'Only approved MCP servers run', 'OBSERVE', { id: 'mcp-approved-servers', mcpApproved: [] });

  it('sends a typed command and a new title; the server keeps the id', async () => {
    seam.listGuardrails.mockResolvedValue([force, list]);
    seam.updateGuardrail.mockResolvedValue({ ...force, title: 'Use --force-with-lease' });
    const { out } = await guardrails('edit', ['ffff11', 'git push -f'], { because: 'Use --force-with-lease' });
    expect(seam.updateGuardrail).toHaveBeenCalledWith(SESSION, force.id, { command: 'git push -f', title: 'Use --force-with-lease' });
    expect(out).toContain('Saved "Use --force-with-lease". What it catches changed');
  });

  it('a title alone says nothing about the count', async () => {
    seam.listGuardrails.mockResolvedValue([force]);
    seam.updateGuardrail.mockResolvedValue({ ...force, title: 'Never force' });
    expect((await guardrails('edit', ['ffff11'], { because: 'Never force' })).out).toBe('Saved "Never force".');
  });

  it('refuses an edit with nothing in it, and the servers list', async () => {
    seam.listGuardrails.mockResolvedValue([force, list]);
    await expect(guardrails('edit', ['ffff11'])).rejects.toThrow('harbor guardrails edit <id>');
    await expect(guardrails('edit', ['ffff11', 'git', 'push'])).rejects.toThrow('Put the command in quotes');
    await expect(guardrails('edit', ['aaaa22', 'git push'])).rejects.toThrow('harbor guardrails servers');
    expect(seam.updateGuardrail).not.toHaveBeenCalled();
  });
});

describe('harbor guardrails library and suggestions', () => {
  const entry = (id: string, command: string, shelf: string): LibraryEntry => ({
    id,
    command,
    why: `Why ${command}.`,
    severity: 'risky',
    shelf,
    tools: [],
  });

  it('lists the library by shelf, marks what is on, and narrows by words', async () => {
    seam.guardrailLibrary.mockResolvedValue([
      entry('git-reset-hard', 'git reset --hard', 'git'),
      entry('docker-prune', 'docker system prune', 'docker'),
    ]);
    seam.listGuardrails.mockResolvedValue([guard('g1', 'x', 'BLOCK', { id: 'git-reset-hard' })]);
    const { result, out } = await guardrails('library');
    expect(result.library?.map((l) => [l.id, l.on])).toEqual([
      ['git-reset-hard', 'BLOCK'],
      ['docker-prune', null],
    ]);
    expect(out).toContain('2 ready-made guardrails, 1 on.');
    expect(out).toContain('git-reset-hard  git reset --hard  (on, blocks)');
    expect(out).toContain('docker:');
    const narrowed = await guardrails('library', ['docker']);
    expect(narrowed.result.library?.map((l) => l.id)).toEqual(['docker-prune']);
  });

  it('lists commands agents ran against a rule first, then what the work suggests', async () => {
    seam.ranAgainstRules.mockResolvedValue([
      {
        finding: { id: 'finding_abc123' },
        option: { id: 'block' },
        command: 'git add -A',
        message: 'm',
        rule: 'Never `git add -A`',
        times: 59,
      },
    ]);
    seam.guardrailSuggestions.mockResolvedValue({
      suggestions: [
        {
          key: 'prisma-db-push',
          command: 'prisma db push',
          title: 't',
          severity: 'irreversible',
          sources: [{ kind: 'script', originUrl: 'https://github.com/acme/api', file: 'package.json', name: 'db:push' }],
          fromWorkspace: true,
        },
      ],
      undrafted: 2,
    });
    const { out } = await guardrails('suggestions');
    expect(out).toContain('ran:abc123  git add -A  ran 59 times');
    expect(out).toContain('rule: Never `git add -A`');
    expect(out).toContain('prisma-db-push  prisma db push');
    expect(out).toContain('the db:push script in acme/api runs it');
    expect(out).toContain('2 rules not read for a command yet');
  });

  it('dismisses a suggestion, and says where a reason went', async () => {
    seam.guardrailSuggestions.mockResolvedValue({
      suggestions: [{ key: 'prisma-db-push', command: 'prisma db push', title: 't', severity: 'low', sources: [], fromWorkspace: false }],
      undrafted: 0,
    });
    seam.dismissGuardrailSuggestion.mockResolvedValue({ proposalId: 'r1' });
    const { out } = await guardrails('dismiss', ['prisma-db-push'], { because: 'we use migrate' });
    expect(seam.dismissGuardrailSuggestion).toHaveBeenCalledWith(SESSION, 'prisma-db-push', 'we use migrate');
    expect(out).toBe('prisma db push is not suggested again. Your reason is in Review as a proposed rule: harbor review');
    await expect(guardrails('dismiss', ['nope'])).rejects.toThrow('No suggestion with id "nope"');
  });
});

describe('harbor guardrails servers', () => {
  const none: ApprovedServers = { guardrail: null, servers: [], offList: [] };
  const listRow = guard('g_0000list01', 'Only approved MCP servers run', 'OBSERVE', {
    id: 'mcp-approved-servers',
    mcpApproved: ['mcp.linear.app'],
  });

  it('says how to start a list when there is none', async () => {
    seam.approvedServers.mockResolvedValue(none);
    expect((await guardrails('servers')).out).toContain('harbor guardrails servers allow mcp.linear.app');
  });

  it('shows what is allowed and what ran off the list', async () => {
    seam.approvedServers.mockResolvedValue({
      guardrail: listRow,
      servers: ['mcp.linear.app'],
      offList: [
        { name: 'mcp.notion.com', stopped: 0, counted: 3, lastAt: '2026-12-02T10:00:00.000Z', approvable: true },
        { name: 'mcp__x__y', stopped: 1, counted: 0, lastAt: '2026-12-01T10:00:00.000Z', approvable: false },
      ],
    });
    const { out } = await guardrails('servers');
    expect(out).toContain('Servers not on this list are counted, not refused.');
    expect(out).toContain('  mcp.linear.app');
    expect(out).toContain('Not on your list, still allowed:');
    expect(out).toContain('mcp.notion.com  3 calls');
    expect(out).toContain('mcp__x__y  1 call  (cannot be allowed by this name)');
  });

  it('allows and removes through the server, which checks the name', async () => {
    seam.editApprovedServers.mockResolvedValue({ guardrail: listRow, servers: ['mcp.linear.app'], offList: [] });
    const first = await guardrails('servers', ['allow', 'mcp.linear.app']);
    expect(seam.editApprovedServers).toHaveBeenCalledWith(SESSION, { add: 'mcp.linear.app' });
    expect(first.out).toContain('harbor guardrails servers block');
    await guardrails('servers', ['remove', 'npx', '@acme/server']);
    expect(seam.editApprovedServers).toHaveBeenLastCalledWith(SESSION, { remove: 'npx @acme/server' });
    await expect(guardrails('servers', ['allow'])).rejects.toThrow('harbor guardrails servers');
  });

  it('block and observe set the list\'s mode, and need a list', async () => {
    seam.approvedServers.mockResolvedValue(none);
    await expect(guardrails('servers', ['block'])).rejects.toThrow('Allow a server first');
    seam.approvedServers.mockResolvedValue({ guardrail: listRow, servers: ['mcp.linear.app'], offList: [] });
    const { out } = await guardrails('servers', ['block']);
    expect(seam.setGuardrailMode).toHaveBeenCalledWith(SESSION, 'g_0000list01', 'BLOCK');
    expect(out).toContain('refused every MCP server not on your list');
    await expect(guardrails('servers', ['nuke'])).rejects.toThrow('harbor guardrails servers');
  });
});
