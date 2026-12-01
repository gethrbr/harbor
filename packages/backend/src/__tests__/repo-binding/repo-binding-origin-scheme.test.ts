/**
 * Security: anyone in the workspace
 * may bind a repo, and the address they type is what everyone's
 * "Open repo" link points at. The schema checked length only, so
 * `javascript://%0aalert(document.domain)` was stored as-is and ran as whoever
 * clicked it, someone with manage rights included.
 *
 * The rule is "an address git itself would fetch from": its scheme is one of
 * git's transports, or it is scp-style `user@host:path`, or it has no scheme
 * at all (`github.com/org/repo`, a local path). Everything else is refused at
 * the door, so no stored row can carry a script.
 */

import {
  bulkCreateRepoBindingSchema,
  createRepoBindingSchema,
} from '@/lib/validations/repo-binding.validation';
import { hasGitRemoteScheme } from '@/utils/origin-url';

const SCRIPT_ORIGINS = [
  'javascript://%0aalert(document.domain)',
  'javascript:alert(document.domain)',
  'JavaScript://%0aalert(1)',
  ' javascript://%0aalert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
];

const REAL_ORIGINS = [
  'https://github.com/acme/api',
  'https://github.com/acme/api.git',
  'http://gitlab.internal/platform/app',
  'git@github.com:acme/api.git',
  'deploy@gitea.example.com:platform/app.git',
  'ssh://git@gitlab.com:2222/platform/app.git',
  'git://example.com/repo.git',
  'git+ssh://git@example.com/repo.git',
  'file:///srv/git/app.git',
  'github.com/acme/api',
  '/srv/git/app.git',
];

describe('repo origin scheme', () => {
  it.each(SCRIPT_ORIGINS)('refuses %s on create', (originUrl) => {
    expect(createRepoBindingSchema.safeParse({ originUrl }).success).toBe(
      false
    );
  });

  it.each(REAL_ORIGINS)('accepts %s on create', (originUrl) => {
    expect(createRepoBindingSchema.safeParse({ originUrl }).success).toBe(true);
  });

  it('refuses a script origin hidden in a bulk batch', () => {
    const parsed = bulkCreateRepoBindingSchema.safeParse({
      items: [
        { originUrl: 'https://github.com/acme/api' },
        { originUrl: 'javascript://%0aalert(document.domain)' },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it('agrees with the schema on both lists', () => {
    for (const raw of SCRIPT_ORIGINS)
      expect(hasGitRemoteScheme(raw)).toBe(false);
    for (const raw of REAL_ORIGINS) expect(hasGitRemoteScheme(raw)).toBe(true);
  });
});
