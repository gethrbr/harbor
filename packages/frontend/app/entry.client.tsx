import { startTransition, StrictMode } from "react";

import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <HydratedRouter />
    </StrictMode>,
    {
      onRecoverableError(error) {
        // Suppress hydration mismatch errors in development
        // These are often caused by browser extensions or Vite HMR
        if (
          import.meta.env.DEV &&
          error instanceof Error &&
          error.message.includes("Hydration")
        ) {
          return;
        }
        console.error(error);
      },
    },
  );
});
