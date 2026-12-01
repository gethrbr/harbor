// The open-source copy's `edition.ts` (`localSources` in `oss/core.config.json`).
//
// The free CLI talks only to the Harbor app on this machine: no browser
// sign-in, no agent setup on other machines, no repo wiring.
import { localLogin } from './auth/local-login.js';
import { readAuth, type LoginResult } from './auth/store.js';
import { isLoopbackUrl, type Endpoints } from './endpoints.js';
import type { InitCommandOptions, SignInOptions } from './edition-types.js';

/** The local app's install secret; there is no browser sign-in. */
export function loginToHarbor(endpoints: Endpoints, options: SignInOptions): Promise<LoginResult> {
  return localLogin(endpoints, options);
}

/**
 * The init modes this CLI does not have refuse with one line saying what it does.
 *
 * So does `init` on a machine signed in to a Harbor server elsewhere: this CLI
 * would swap that sign-in for the app on this machine, and a machine set up
 * before the free CLI took this package name reaches it through `harbor update`.
 */
export async function runHostedInit({ flags }: InitCommandOptions): Promise<number | null> {
  // A cloud agent's setup script runs `init --headless`, often as
  // `harborloop@latest`, and a non-zero exit can stop the session it sets up.
  // One line out and exit 0, the contract that setup line was written against.
  if (flags.headless !== undefined) {
    process.stdout.write('harbor init --headless is not part of this CLI. Nothing changed, the session goes on without Harbor.\n');
    return 0;
  }
  const cloudOnly = (['repo', 'plugin', 'cloud'] as const).find((flag) => flags[flag] !== undefined);
  if (cloudOnly !== undefined) {
    process.stderr.write(
      `harbor init --${cloudOnly} is not part of this CLI. ` +
        `It sets up the Harbor app on this machine: harbor local.\n`
    );
    return 2;
  }
  const elsewhere = await signedInElsewhere();
  if (elsewhere === null) return null;
  process.stderr.write(signedInElsewhereLines(elsewhere).join('\n') + '\n');
  return 2;
}

/** The server this machine is signed in to, when it is not one on this machine. */
async function signedInElsewhere(): Promise<string | null> {
  const auth = await readAuth().catch(() => null);
  if (auth === null || auth.edition === 'local' || isLoopbackUrl(auth.apiUrl)) return null;
  try {
    return new URL(auth.apiUrl).host;
  } catch {
    return auth.apiUrl;
  }
}

/** What `init` says, and changes nothing, on a machine signed in to a server elsewhere. */
export function signedInElsewhereLines(host: string): readonly string[] {
  return [
    `harbor: this machine is signed in to ${host}, not to a Harbor app on this machine. Nothing changed.`,
    '  This CLI runs only the Harbor app on this machine. For that server, use the CLI its web app gives you.',
    '  To move this machine to the Harbor app here instead: harbor uninstall, then harbor local.',
  ];
}
