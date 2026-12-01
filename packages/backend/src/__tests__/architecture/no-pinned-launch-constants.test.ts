import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '../..');

const PINNED =
  /export\s+const\s+([A-Z0-9_]*(?:ENABLED|DISABLED))\s*(?::\s*boolean\s*)?=\s*(true|false)\s*;/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('no pinned launch constant gates a sender', () => {
  describe('the detector itself', () => {
    it('matches the shape that was deleted', () => {
      const sample = 'export const KNOWLEDGE_EMAIL_ENABLED = false;';
      expect([...sample.matchAll(PINNED)]).toHaveLength(1);
    });

    it('matches a `true`-pinned one too: the direction is not the problem', () => {
      const sample = 'export const CONFLICT_NUDGE_SEND_ENABLED = true;';
      expect([...sample.matchAll(PINNED)]).toHaveLength(1);
    });

    it('does NOT match an env-driven switch, which IS runtime-changeable', () => {
      const sample =
        "export const KG_CAPTURE_DEDUPE_ENABLED = process.env.KG_CAPTURE_DEDUPE_ENABLED !== 'false';";
      expect([...sample.matchAll(PINNED)]).toHaveLength(0);
    });

    it('does NOT match a comment describing the retired pattern', () => {
      const sample =
        '// export const KNOWLEDGE_EMAIL_ENABLED = false; (deleted)';
      const hits = [...sample.matchAll(PINNED)].filter(
        (m) => !sample.slice(0, m.index).trimStart().startsWith('//')
      );
      expect(hits).toHaveLength(0);
    });
  });

  it('finds none anywhere under src/', () => {
    const offenders: string[] = [];

    for (const file of walk(SRC)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const match of content.matchAll(PINNED)) {
        const before = content.slice(0, match.index);
        const line = before.split('\n').pop() ?? '';
        if (
          line.trimStart().startsWith('//') ||
          line.trimStart().startsWith('*')
        ) {
          continue;
        }
        offenders.push(
          `${path.relative(SRC, file)}: ${match[1]} = ${match[2]}`
        );
      }
    }

    expect(offenders).toEqual([]);
  });
});
