import i18n from "i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import { initReactI18next } from "react-i18next";

import enCommon from "./locales/en/common.json";
import enContext from "./locales/en/context.json";
import enWorkspace from "./locales/en/workspace.json";

// The cloud adds its own namespaces (`agents`, `navigation`, `auth`) in
// `cloud/i18n.ts`, and the connector screens add `integrations`
// (`components/integrations/i18n.ts`).
const resources = {
  en: {
    common: enCommon,
    context: enContext,
    workspace: enWorkspace,
  },
};

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources,
    // i18next v25 prints a Locize ad to the console on every init (see
    // `showSupportNotice` in its options - default `true`). It fires once per
    // process, so in dev it is the first thing under the server banner and in
    // the browser it is the first line of the app's console. Nothing here uses
    // the Locize backend; the notice is pure noise for us.
    showSupportNotice: false,
    fallbackLng: "en",
    defaultNS: "common",
    ns: ["common", "context", "workspace"],
    interpolation: {
      escapeValue: false,
    },
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
    },
  });

export default i18n;
