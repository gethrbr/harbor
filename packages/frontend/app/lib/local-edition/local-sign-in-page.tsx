import { Logo } from "@/assets/logo";

/**
 * What the local edition shows where the cloud shows its sign-in.
 *
 * There is no login form: the browser session comes from a one-time link that
 * only the person at this machine can get, so the page names the command.
 */
export function LocalSignInPage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm space-y-6 text-center">
        <Logo size={40} className="mx-auto" />
        <div className="space-y-2">
          <h1 className="text-2xl font-display font-medium text-text-primary">
            Open Harbor from your terminal
          </h1>
          <p className="text-sm text-text-secondary">
            This Harbor runs on your machine and has no password. Run this
            command to open it signed in:
          </p>
        </div>
        <code className="block rounded-lg border border-border bg-card px-3 py-2 font-mono text-sm text-text-primary">
          harbor ui
        </code>
        <p className="text-xs text-text-tertiary">
          Each link works once and only on this computer.
        </p>
        <div className="space-y-2 border-t border-border pt-6">
          <p className="text-sm text-text-secondary">
            No <code className="font-mono">harbor</code> command yet? Run this
            in the repo you work in. It installs the command, connects your
            coding agents and turns Harbor on in that repo:
          </p>
          <code className="block rounded-lg border border-border bg-card px-3 py-2 font-mono text-sm text-text-primary">
            npx harborloop local
          </code>
        </div>
      </div>
    </main>
  );
}
