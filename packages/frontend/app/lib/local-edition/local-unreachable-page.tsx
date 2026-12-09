import { Logo } from "@/assets/logo";
import { Button } from "@/components/ui/button";
import { thisComputer } from "@/lib/platform-words";

/**
 * What the local edition shows when Harbor's server on this Mac stops
 * answering: it is not a sign-out, so the page says what happened and keeps
 * asking, and the app comes back by itself once the server does.
 */
export function LocalUnreachablePage({
  onRetry,
}: {
  onRetry: () => void;
}): React.ReactElement {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm space-y-6 text-center">
        <Logo size={40} className="mx-auto" />
        <div className="space-y-2">
          <h1 className="text-2xl font-display font-medium text-text-primary">
            Harbor is not answering
          </h1>
          <p className="text-sm text-text-secondary">
            The Harbor server on {thisComputer()} stopped or is restarting.
            Harbor asks again every few seconds and opens here when it is back.
          </p>
        </div>
        <Button variant="secondary" onClick={onRetry}>
          Try again now
        </Button>
        <div className="space-y-2 border-t border-border pt-6">
          <p className="text-sm text-text-secondary">
            Still not back? Start it from your terminal:
          </p>
          <code className="block rounded-lg border border-border bg-card px-3 py-2 font-mono text-sm text-text-primary">
            harbor local
          </code>
        </div>
      </div>
    </main>
  );
}
