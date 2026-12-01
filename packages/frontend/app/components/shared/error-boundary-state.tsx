import { AlertTriangle, FileQuestion } from "lucide-react";
import { isRouteErrorResponse } from "react-router";

import { Button } from "@/components/ui/button";
import { pageTitleClass } from "@/lib/type-roles";

interface ErrorBoundaryStateProps {
  error: unknown;
}

interface ParsedError {
  is404: boolean;
  title: string;
  description: string;
  stack?: string;
}

function parseError(error: unknown): ParsedError {
  if (isRouteErrorResponse(error)) {
    const is404 = error.status === 404;
    return {
      is404,
      title: is404 ? "Page not found" : "Something went wrong",
      description: is404
        ? "The page you're looking for doesn't exist or has been moved."
        : error.statusText || "An unexpected error occurred.",
    };
  }

  const isDev = import.meta.env.DEV;
  const isError = error instanceof Error;

  return {
    is404: false,
    title: "Something went wrong",
    description:
      isDev && isError ? error.message : "An unexpected error occurred.",
    stack: isDev && isError ? error.stack : undefined,
  };
}

export function ErrorBoundaryState({ error }: ErrorBoundaryStateProps) {
  const { is404, title, description, stack } = parseError(error);
  const Icon = is404 ? FileQuestion : AlertTriangle;

  const handleGoBack = () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = "/";
    }
  };

  const handleGoHome = () => {
    window.location.href = "/";
  };

  const handleReload = () => {
    window.location.reload();
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4">
      <div className="max-w-md w-full">
        <div className="flex flex-col items-center text-center gap-6">
          <div className="flex size-12 items-center justify-center rounded-lg bg-neutral-100">
            <Icon className="size-5 text-text-tertiary" strokeWidth={1.75} />
          </div>
          <div className="flex flex-col gap-2">
            <h1 className={pageTitleClass}>{title}</h1>
            <p className="text-sm text-text-tertiary leading-relaxed">
              {description}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {is404 ? (
              <>
                <Button variant="secondary" onClick={handleGoBack}>
                  Go back
                </Button>
                <Button variant="primary" onClick={handleGoHome}>
                  Go home
                </Button>
              </>
            ) : (
              <>
                <Button variant="secondary" onClick={handleGoHome}>
                  Go home
                </Button>
                <Button variant="primary" onClick={handleReload}>
                  Try again
                </Button>
              </>
            )}
          </div>
        </div>
        {stack && (
          <details className="mt-8 text-left">
            <summary className="cursor-pointer text-xs text-text-tertiary hover:text-text-primary transition-colors mb-3 select-none">
              Show technical details
            </summary>
            <div className="rounded-lg border border-neutral-200 bg-neutral-100/40 p-4 overflow-hidden">
              <pre className="text-xs text-text-tertiary overflow-x-auto whitespace-pre-wrap break-words font-mono">
                <code>{stack}</code>
              </pre>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
