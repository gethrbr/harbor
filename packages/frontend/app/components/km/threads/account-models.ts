/**
 * Models an agent's account can and cannot use. Codex lists every model it
 * ships with, and separately the ones the signed-in account's plan allows;
 * the desktop catalog marks the others `onAccount: false`, and when the
 * person's own setting is one of them it names the account's first model as
 * the default instead (`settingNotOnAccount`).
 *
 * A run with no model picked goes to the agent with none, so the agent reads
 * its own setting and fails on it ("The 'gpt-6.2-sol' model is not supported
 * when using Codex with a ChatGPT account"). `startModel` names the usable
 * default then; `refusedRetry` is what the chat offers after such a failure.
 */
import type { AgentCatalogEntry, AgentModel } from "./model";
import { refusedModel } from "./second-opinion-model";

type CatalogPart = Pick<
  AgentCatalogEntry,
  "models" | "defaultModel" | "settingNotOnAccount"
>;

/** Whether the account can use the model, as far as Harbor knows. */
export function isOnAccount(model: AgentModel): boolean {
  return model.onAccount !== false;
}

/**
 * The model a run goes with: the one picked; with none picked, the agent's
 * usable default when its own setting is not on the account; else none (the
 * agent's own default).
 */
export function startModel(
  entry: CatalogPart | undefined,
  model: string | null,
): string | null {
  if (model !== null) return model;
  return entry?.settingNotOnAccount ? entry.defaultModel : null;
}

/** What the chat offers after the agent refused a model: the model it refused, and one to try. */
export interface RefusedRetry {
  /** The model the agent could not use, as named. */
  model: string;
  /** The first other model the account lists, or null when there is none. */
  to: AgentModel | null;
}

/** The model an error names in quotes ("The 'gpt-6.2-sol' model is not supported"). */
function quotedModel(error: string): string | null {
  return /['"`]([\w.:/[\]-]+)['"`]/.exec(error)?.[1] ?? null;
}

/**
 * After a run ended with `error`: when the agent refused the model it ran on
 * (`refusedModel`), which one that was and the next one to try; else null.
 * `ranOn` is the model the run was sent with, null for the agent's default.
 */
export function refusedRetry(
  error: string | null,
  ranOn: string | null,
  entry: CatalogPart | undefined,
): RefusedRetry | null {
  if (!error || !refusedModel(error)) return null;
  const model =
    ranOn ??
    quotedModel(error) ??
    entry?.settingNotOnAccount ??
    entry?.defaultModel ??
    null;
  if (!model) return null;
  const to =
    entry?.models.find((each) => isOnAccount(each) && each.id !== model) ??
    null;
  return { model, to };
}
