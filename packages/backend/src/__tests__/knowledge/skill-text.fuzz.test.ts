// Property tests for the SKILL.md frontmatter Harbor writes and reads. A skill's name and
// description come from the person (POST /skills) or from a SKILL.md in a cloned repo, so
// the reader must take any text without throwing, and what Harbor writes must read back
// as written: the Skills screen shows the description it reads, not the one it was given.

import fc from 'fast-check';

import { skillCreateBodySchema } from '@/knowledge/contract';
import {
  frontmatterOf,
  skillFolderOf,
  skillPathIn,
  skillText,
} from '@/knowledge/skills';

/** A name `POST /skills` accepts: lowercase words joined by single hyphens. */
const skillName: fc.Arbitrary<string> = fc
  .array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 })
  .map((words) => words.join('-'))
  .filter((name) => skillCreateBodySchema.shape.name.safeParse(name).success);

/** Text with the characters YAML and the reader treat specially, mixed with plain words. */
const yamlish: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      { arbitrary: fc.constantFrom("'", '"', '\\'), weight: 2 },
      fc.constantFrom(
        ':',
        ': ',
        '#',
        ' #',
        "'",
        '"',
        '`',
        '\\',
        '-',
        '---',
        '\n',
        '\t',
        ' ',
        '(',
        '[',
        '{',
        '|',
        '>',
        '&',
        '*',
        '!',
        '%',
        '@'
      ),
      fc.stringMatching(/^[A-Za-z0-9]{1,6}$/),
      fc.string({ maxLength: 4, unit: 'grapheme' })
    ),
    { maxLength: 24 }
  )
  .map((parts) => parts.join(''));

/** What the reader should give back for a description: one line, spaces collapsed. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

describe('frontmatterOf: any text', () => {
  it('never throws and always answers two strings', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          yamlish,
          yamlish.map((t) => `---\n${t}`)
        ),
        (text) => {
          const read = frontmatterOf(text);
          expect(typeof read.name).toBe('string');
          expect(typeof read.description).toBe('string');
        }
      )
    );
  });

  it('is deterministic', () => {
    fc.assert(
      fc.property(
        yamlish.map((t) => `---\n${t}\n---\n`),
        (text) => {
          expect(frontmatterOf(text)).toEqual(frontmatterOf(text));
        }
      )
    );
  });
});

describe('skillText then frontmatterOf: a new skill reads back as written', () => {
  it('keeps the name and the description, whatever the description holds', () => {
    fc.assert(
      fc.property(skillName, yamlish, yamlish, (name, description, body) => {
        fc.pre(
          skillCreateBodySchema.shape.description.safeParse(description).success
        );
        fc.pre(oneLine(description) !== '');
        const read = frontmatterOf(skillText(name, description, body));
        expect(read).toEqual({ name, description: oneLine(description) });
      })
    );
  });
});

describe('skillPathIn and skillFolderOf: a skill path stays in its folder', () => {
  it('a valid name maps to one folder under the base and back', () => {
    fc.assert(
      fc.property(
        fc
          .array(fc.stringMatching(/^[A-Za-z0-9 _.-]{1,8}$/), {
            minLength: 1,
            maxLength: 4,
          })
          .map((parts) => `/${parts.join('/')}`),
        skillName,
        (base, name) => {
          const path = skillPathIn(base, name);
          expect(path.startsWith(`${base}/.claude/skills/`)).toBe(true);
          expect(skillFolderOf(path)).toEqual({ base, name });
        }
      )
    );
  });
});
