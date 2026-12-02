import { normalizeOriginUrl, extractDisplayName } from '@/utils/origin-url';

const CANON = 'https://github.com/org/repo';

describe('normalizeOriginUrl', () => {
  it('canonicalizes every remote form of the same repo to one key', () => {
    const forms = [
      'https://github.com/org/repo',
      'https://github.com/org/repo.git',
      'https://github.com/org/repo/',
      'git@github.com:org/repo.git',
      'ssh://git@github.com/org/repo.git',
      'github.com/org/repo', // schemeless
      'https://github.com/Org/Repo', // path case
      'https://www.github.com/org/repo', // www.
      'https://user:tok@github.com/org/repo', // userinfo
      'HTTPS://GitHub.com/Org/Repo.git',
      'ssh://git@github.com:2222/org/repo.git',
      'https://github.com/org/repo.git/',
    ];
    for (const f of forms) {
      expect(normalizeOriginUrl(f)).toBe(CANON);
    }
  });

  it('handles a non-git scp user (deploy@…)', () => {
    expect(normalizeOriginUrl('deploy@git.company.com:platform/app.git')).toBe(
      'https://git.company.com/platform/app'
    );
  });

  it('is idempotent (write==read symmetry) for every form', () => {
    const inputs = [
      'git@github.com:Org/Repo.git',
      'ssh://git@gitlab.example.com:22/a/b.git',
      'github.com/x/y',
      'org/repo', // bare
      'https://user@host/A/B/',
      'not a url at all @#$',
      '',
    ];
    for (const raw of inputs) {
      const once = normalizeOriginUrl(raw);
      expect(normalizeOriginUrl(once)).toBe(once);
    }
  });

  it('never throws: a bare `org/repo` degrades to a stable key, not a crash', () => {
    expect(() => normalizeOriginUrl('org/repo')).not.toThrow();
    expect(normalizeOriginUrl('org/repo')).toBe('https://org/repo');
    // same repo, uppercase → same key (case-insensitive)
    expect(normalizeOriginUrl('Org/Repo')).toBe('https://org/repo');
  });

  // CodeQL js/polynomial-redos: `/\/+$/` was tried at every slash of a run,
  // quadratic on an origin the caller sent. 200k slashes took seconds.
  it('strips trailing slashes in linear time, and only trailing ones', () => {
    const run = '/'.repeat(200_000);
    const start = performance.now();
    normalizeOriginUrl(`org${run}x`);
    normalizeOriginUrl(`::${run}x`);
    expect(performance.now() - start).toBeLessThan(500);
    expect(normalizeOriginUrl('https://github.com/org/app.git///')).toBe(
      'https://github.com/org/app'
    );
    expect(normalizeOriginUrl('::a///')).toBe('https://::a');
  });

  it('never throws on garbage / empty input', () => {
    for (const junk of ['', '   ', '@@@', 'http://', '::::', 'C:\\weird']) {
      expect(() => normalizeOriginUrl(junk)).not.toThrow();
    }
    expect(normalizeOriginUrl('')).toBe('');
  });

  it('extractDisplayName returns the org/repo path', () => {
    expect(extractDisplayName(CANON)).toBe('org/repo');
    // tolerant of a non-URL input
    expect(extractDisplayName('org/repo')).toBe('org/repo');
  });
});
