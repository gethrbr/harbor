import { CsrfProvider } from "./csrf-provider";
import { I18nProvider } from "./i18n-provider";
import { TanstackProvider } from "./query-client";
import { ThemeProvider } from "../../components/shared/theme-provider";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <I18nProvider>
      <TanstackProvider>
        <ThemeProvider storageKey="vite-ui-theme">
          <CsrfProvider>{children}</CsrfProvider>
        </ThemeProvider>
      </TanstackProvider>
    </I18nProvider>
  );
}
