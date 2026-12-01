import { describe, expect, it } from 'vitest';

import { hashDocument, parseManifest, renderManifest } from '../documents/manifest.js';

const BODY = '# Design system\n\nSpacing is a 4px scale.\n';

/** A version 1 manifest: names only, no digests, no stamp. */
const V1 = [
  '# Files in this directory that harbor maintains.',
  '# Anything not listed here was written by a human and is never touched.',
  'design-system.md',
  'runbook.md',
  '',
].join('\n');

describe('parseManifest', () => {
  it('reads a v1 manifest: names, and no claim about their contents', () => {
    const parsed = parseManifest(V1);

    expect(parsed.files).toEqual(['design-system.md', 'runbook.md']);
    expect(parsed.hashes.size).toBe(0);
    expect(parsed.workspaceId).toBeNull();
  });

  it('round-trips digests and the workspace stamp', () => {
    const rendered = renderManifest(
      [
        { file: 'design-system.md', sha256: hashDocument(BODY) },
        { file: 'runbook.md', sha256: null },
      ],
      'ws_1'
    );
    const parsed = parseManifest(rendered);

    expect(parsed.files).toEqual(['design-system.md', 'runbook.md']);
    expect(parsed.hashes.get('design-system.md')).toBe(hashDocument(BODY));
    expect(parsed.hashes.has('runbook.md')).toBe(false);
    expect(parsed.workspaceId).toBe('ws_1');
  });

  it('keeps every non-comment line a bare filename, so an older reader still sees its own files', () => {
    const rendered = renderManifest(
      [{ file: 'design-system.md', sha256: hashDocument(BODY) }],
      'ws_1'
    );

    const asOldReaderSees = rendered
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    expect(asOldReaderSees).toEqual(['design-system.md']);
  });

  it('never drops the workspace stamp on a re-render', () => {
    // The stamp is what authorises reclaiming a repo whose documents were all
    // disconnected. A render that loses it leaves those files unreclaimable
    // forever, and nothing anywhere can tell you they are there.
    const once = renderManifest([{ file: 'a.md', sha256: null }], 'ws_1');
    const twice = renderManifest(
      parseManifest(once).files.map((file) => ({ file, sha256: null })),
      parseManifest(once).workspaceId
    );

    expect(parseManifest(twice).workspaceId).toBe('ws_1');
  });

  it('ignores a digest for a file the manifest does not claim', () => {
    const forged = `${V1}# sha256 ${'0'.repeat(64)}  ../../.ssh/id_rsa\n`;

    const parsed = parseManifest(forged);

    expect(parsed.files).toEqual(['design-system.md', 'runbook.md']);
    expect(parsed.hashes.size).toBe(0);
  });
});
