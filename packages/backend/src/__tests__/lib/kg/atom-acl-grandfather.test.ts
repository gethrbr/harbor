import * as fs from 'fs';
import * as path from 'path';

import {
  ATOM_ACL_GRANDFATHER,
  ATOM_SOURCE_VISIBILITIES,
  isAtomSourceVisibility,
} from '@/lib/kg/atom-acl';

const ATOM_ACL_SOURCE = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'lib',
  'kg',
  'atom-acl.ts'
);

describe('the ACL grandfather clause', () => {
  // ── The pin ────────────────────────────────────────────────────────────────

  it('is still ENABLED: delete this assertion at cutover, do not loosen it', () => {
    expect(ATOM_ACL_GRANDFATHER.enabled).toBe(true);
  });

  it('resolves an unstamped atom to WORKSPACE, the widest reach the clause may grant', () => {
    // Not PUBLIC. A legacy atom whose source nobody recorded is at most
    // workspace-wide; reading it as PUBLIC would widen its reach beyond what
    // it was written under.
    expect(ATOM_ACL_GRANDFATHER.treatNullAs).toBe('WORKSPACE');
    expect(isAtomSourceVisibility(ATOM_ACL_GRANDFATHER.treatNullAs)).toBe(true);
  });

  it('carries the cutoff date that splits legacy atoms from stamped ones', () => {
    const landed = new Date(ATOM_ACL_GRANDFATHER.landedAt);
    expect(Number.isNaN(landed.getTime())).toBe(false);
    expect(ATOM_ACL_GRANDFATHER.landedAt).toBe('2026-08-10T23:00:00.000Z');
  });

  it('is not overridable by an env var: the cutoff changes only in code', () => {
    // The cutover must be a reviewed commit, not a toggle that can be set and
    // left behind. Asserted on the module source because
    // the absence of a behaviour is otherwise untestable.
    const source = fs.readFileSync(ATOM_ACL_SOURCE, 'utf-8');
    expect(source).not.toMatch(/process\.env/);
  });

  // ── The vocabulary the clause resolves into ────────────────────────────────

  it('accepts every declared visibility and nothing else', () => {
    for (const v of ATOM_SOURCE_VISIBILITIES) {
      expect(isAtomSourceVisibility(v)).toBe(true);
    }
    for (const bad of [
      'workspace',
      'Workspace',
      'ORG',
      '',
      null,
      undefined,
      0,
      {},
    ]) {
      expect(isAtomSourceVisibility(bad)).toBe(false);
    }
  });
});
