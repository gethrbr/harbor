/**
 * The guardrail logic the Guardrails page and `harbor guardrails` share
 * through the server: a typed command read into a matcher, and the approved
 * MCP servers list's checks.
 */
import {
  approvedServerError,
  isApprovedList,
  offListServers,
  type ApprovedListFire,
} from '@/lib/guardrails/approved-servers';
import { commandMatcher } from '@/lib/guardrails/command-matcher';
import {
  approvedServersEditSchema,
  createGuardrailSchema,
  updateGuardrailSchema,
} from '@/lib/validations/guardrail.validation';

describe('commandMatcher', () => {
  it('reads the program, its words and its flags', () => {
    expect(commandMatcher('git push --force origin')).toEqual({
      id: 'knowledge-git-push-origin---force',
      program: 'git',
      argv: ['push', 'origin'],
      flags: ['--force'],
    });
  });

  it('stops at a placeholder or a wildcard', () => {
    expect(commandMatcher('rm -rf <dir> --no-preserve-root')).toEqual({
      id: 'knowledge-rm--rf',
      program: 'rm',
      flags: ['-rf'],
    });
  });

  it('keeps the rule its own id on an edit, so its fires stay counted', () => {
    expect(commandMatcher('git reset --hard', 'git-reset-hard').id).toBe(
      'git-reset-hard'
    );
  });

  it('refuses an empty command and a program no machine would match', () => {
    expect(() => commandMatcher('   ')).toThrow('names no command');
    expect(() => commandMatcher('x'.repeat(81))).toThrow(
      'longer than any program name'
    );
  });
});

describe('create and update take a typed command', () => {
  const base = { title: 'No force push', origin: 'AUTHORED' };

  it('takes a matcher or a command, never both and never neither', () => {
    expect(
      createGuardrailSchema.safeParse({ ...base, command: 'git push --force' })
        .success
    ).toBe(true);
    expect(createGuardrailSchema.safeParse(base).success).toBe(false);
    expect(
      createGuardrailSchema.safeParse({
        ...base,
        command: 'git push --force',
        matcher: { id: 'x', program: 'git' },
      }).success
    ).toBe(false);
  });

  it('takes one command on one line', () => {
    expect(
      createGuardrailSchema.safeParse({ ...base, command: 'git push\nrm -rf' })
        .success
    ).toBe(false);
  });

  it('an edit names a matcher or a command, not both', () => {
    expect(
      updateGuardrailSchema.safeParse({ command: 'git push' }).success
    ).toBe(true);
    expect(
      updateGuardrailSchema.safeParse({
        command: 'git push',
        matcher: { id: 'x', program: 'git' },
      }).success
    ).toBe(false);
  });
});

describe('approved servers', () => {
  it('allows one server or removes one per request', () => {
    expect(
      approvedServersEditSchema.safeParse({ add: 'mcp.linear.app' }).success
    ).toBe(true);
    expect(
      approvedServersEditSchema.safeParse({ remove: 'mcp.linear.app' }).success
    ).toBe(true);
    expect(approvedServersEditSchema.safeParse({}).success).toBe(false);
    expect(
      approvedServersEditSchema.safeParse({ add: 'a', remove: 'b' }).success
    ).toBe(false);
  });

  it('refuses a name that hides part of the command, a duplicate, and an empty one', () => {
    expect(approvedServerError('mcp.linear.app', [])).toBeNull();
    expect(approvedServerError('node …/server.js', [])).toMatch(/hides part/);
    expect(approvedServerError('bash -c', [])).toMatch(/hides part/);
    expect(approvedServerError('MCP.Linear.app', ['mcp.linear.app'])).toMatch(
      /already on the list/
    );
    expect(approvedServerError('', [])).toMatch(/Name the server/);
    expect(approvedServerError('a\u0007b', [])).toMatch(/one server per line/);
  });

  it('knows the list row by its matcher', () => {
    expect(
      isApprovedList({ id: 'mcp-approved-servers', mcpApproved: [] })
    ).toBe(true);
    expect(isApprovedList({ id: 'git', program: 'git' })).toBe(false);
    expect(isApprovedList(null)).toBe(false);
  });

  const fire = (
    program: string,
    mode: string,
    firedAt: string
  ): ApprovedListFire => ({ program, mode, firedAt });

  it('groups fires by server, splits stopped from counted, newest first', () => {
    expect(
      offListServers(
        [
          fire('mcp.notion.com', 'BLOCK', '2026-12-02T10:00:00.000Z'),
          fire(
            'claude-in-chrome (no config)',
            'OBSERVE',
            '2026-12-02T09:00:00.000Z'
          ),
          fire(
            'claude-in-chrome (no config)',
            'BLOCK',
            '2026-12-02T11:00:00.000Z'
          ),
        ],
        ['mcp.linear.app']
      )
    ).toEqual([
      {
        name: 'claude-in-chrome (no config)',
        stopped: 1,
        counted: 1,
        lastAt: '2026-12-02T11:00:00.000Z',
        approvable: true,
      },
      {
        name: 'mcp.notion.com',
        stopped: 1,
        counted: 0,
        lastAt: '2026-12-02T10:00:00.000Z',
        approvable: true,
      },
    ]);
  });

  it('reads a fire time from the database as a Date', () => {
    const [server] = offListServers(
      [
        {
          program: 'mcp.notion.com',
          mode: 'HOLD',
          firedAt: new Date('2026-12-02T10:00:00.000Z'),
        },
      ],
      []
    );
    expect(server?.lastAt).toBe('2026-12-02T10:00:00.000Z');
  });

  it('leaves out a server approved since, and offers no Allow for a tool name', () => {
    expect(
      offListServers(
        [fire('MCP.Notion.com', 'BLOCK', '2026-12-02T10:00:00.000Z')],
        ['mcp.notion.com']
      )
    ).toEqual([]);
    expect(
      offListServers(
        [
          fire(
            'mcp__notion__notion-get-self',
            'BLOCK',
            '2026-12-02T10:00:00.000Z'
          ),
          fire('MCP:list_charges', 'BLOCK', '2026-12-02T10:00:00.000Z'),
        ],
        []
      ).map((server) => server.approvable)
    ).toEqual([false, false]);
  });
});
