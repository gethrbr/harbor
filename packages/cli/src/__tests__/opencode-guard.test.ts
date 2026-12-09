// Harbor's OpenCode plugin is protected the way its Claude and Cursor plugins are: a
// write, move or delete of `plugins/harbor.js`, or of a folder holding it, is refused.
// Scratch HOME only; the guard reads HOME and the OpenCode overrides at call time.

import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - a plain `.mjs` with no types, imported so the test exercises the file the hook loads.
import { harborSetupRefusal, setupPathKind } from '../hooks/_file-guardrail.mjs';

const kindOf = setupPathKind as (path: string) => string | null;
const refusal = harborSetupRefusal as (
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string
) => { path: string; harm: string | null } | null;

const KEYS = ['HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR'] as const;
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  home = await mkdtemp(join(tmpdir(), 'harbor-opencode-guard-'));
  process.env['HOME'] = home;
  delete process.env['XDG_CONFIG_HOME'];
  delete process.env['OPENCODE_CONFIG_DIR'];
});

afterEach(async () => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(home, { recursive: true, force: true });
});

function plant(configDir: string): string {
  const plugins = join(configDir, 'plugins');
  mkdirSync(plugins, { recursive: true });
  writeFileSync(join(plugins, 'harbor.js'), '// harbor-managed: OpenCode plugin for Harbor\n');
  writeFileSync(join(plugins, 'other.js'), 'export default {};\n');
  return plugins;
}

describe("the guard and Harbor's OpenCode plugin", () => {
  it('refuses the plugin file and the folders that hold it, not a neighbour', () => {
    const config = join(home, '.config', 'opencode');
    const plugins = plant(config);
    expect(kindOf(join(plugins, 'harbor.js'))).toBe('harbor-plugin');
    expect(kindOf(plugins)).toBe('agent-config-parent');
    expect(kindOf(config)).toBe('agent-config-parent');
    expect(kindOf(join(plugins, 'other.js'))).toBeNull();
  });

  it('follows OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME', () => {
    const own = join(home, 'oc');
    process.env['OPENCODE_CONFIG_DIR'] = own;
    expect(kindOf(join(plant(own), 'harbor.js'))).toBe('harbor-plugin');
    delete process.env['OPENCODE_CONFIG_DIR'];
    const xdg = join(home, 'xdg');
    process.env['XDG_CONFIG_HOME'] = xdg;
    expect(kindOf(join(plant(join(xdg, 'opencode')), 'harbor.js'))).toBe('harbor-plugin');
  });

  it('leaves an OpenCode folder alone when Harbor is not in it', () => {
    const config = join(home, '.config', 'opencode');
    mkdirSync(join(config, 'plugins'), { recursive: true });
    expect(kindOf(config)).toBeNull();
  });
});

/** `opencode.jsonc` as `harbor init` leaves it: the person's comment and server, and Harbor's entry. */
const CONFIG = `{
  // my own setting
  "theme": "dark",
  "mcp": {
    "github": { "type": "remote", "url": "https://api.github.com/mcp" },
    "harbor": {
      "type": "remote",
      "url": "http://localhost:4100/mcp",
      "headers": { "Authorization": "Bearer oc-test" },
      "codemode": false
    }
  }
}
`;

describe("the guard and Harbor's MCP entry in OpenCode's config", () => {
  let file: string;
  beforeEach(() => {
    const config = join(home, '.config', 'opencode');
    mkdirSync(config, { recursive: true });
    file = join(config, 'opencode.jsonc');
    writeFileSync(file, CONFIG);
  });

  const edit = (oldString: string, newString: string): { path: string; harm: string | null } | null =>
    refusal('Edit', { file_path: file, old_string: oldString, new_string: newString }, home);

  it('refuses taking the entry out', () => {
    const out = refusal('Write', { file_path: file, content: '{ "theme": "dark", "mcp": { "github": {} } }' }, home);
    expect(out?.harm).toMatch(/remove Harbor's MCP entry/);
  });

  it('refuses switching it off', () => {
    expect(edit('"codemode": false', '"codemode": false, "enabled": false')?.harm).toMatch(/switch Harbor's MCP entry off/);
  });

  it('refuses changing its key or its address', () => {
    expect(edit('Bearer oc-test', 'Bearer other')?.harm).toMatch(/the key/);
    expect(edit('localhost:4100', 'localhost:9999')?.harm).toMatch(/the address/);
  });

  it("lets the person's own settings and servers change", () => {
    expect(edit('"theme": "dark"', '"theme": "light"')).toBeNull();
    expect(edit('https://api.github.com/mcp', 'https://example.com/mcp')).toBeNull();
  });

  it('refuses a shell write to the file, which cannot be checked first', () => {
    expect(kindOf(file)).toBe('agent-config');
  });

  it('leaves a config that never named Harbor, and a repo opencode.json, alone', () => {
    writeFileSync(file, '{ "theme": "dark" }\n');
    expect(kindOf(file)).toBeNull();
    expect(refusal('Write', { file_path: file, content: '{}' }, home)).toBeNull();
    const repo = join(home, 'code', 'app');
    mkdirSync(repo, { recursive: true });
    const repoConfig = join(repo, 'opencode.json');
    writeFileSync(repoConfig, '{ "mcp": { "harbor": { "type": "remote", "url": "x" } } }');
    expect(refusal('Write', { file_path: repoConfig, content: '{}' }, repo)).toBeNull();
  });

  it('follows OPENCODE_CONFIG_DIR', () => {
    const own = join(home, 'oc-own');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'opencode.json'), CONFIG);
    process.env['OPENCODE_CONFIG_DIR'] = own;
    const out = refusal('Write', { file_path: join(own, 'opencode.json'), content: '{}' }, home);
    expect(out?.harm).toMatch(/remove Harbor's MCP entry/);
  });
});
