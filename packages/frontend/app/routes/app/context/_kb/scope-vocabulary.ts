/**
 * The scope ladder's vocabulary, client side.
 *
 * The ladder is exactly Workspace > Space. Every level in
 * `ContextScopeLevel` is selectable, so there is nothing to filter.
 *
 * The middle rung keeps `spaceId` everywhere in the wire format but *reads*
 * as a Space: what it holds is a division of the company - Engineering,
 * Design, Go-to-Market. Only the word moves.
 */
import { useCallback } from "react";

import { useTranslation } from "react-i18next";

import type { ContextScopeLevel } from "@/lib/api/conventions";

export interface ScopeVocabulary {
  levelLabel: (level: ContextScopeLevel) => string;
  /** The middle rung's noun - "Space". */
  midLabel: string;
  midLabelPlural: string;
  midPlaceholder: string;
}

export function useScopeVocabulary(): ScopeVocabulary {
  const { t } = useTranslation("context");

  const levelLabel = useCallback(
    (level: ContextScopeLevel) => t(`scope.levels.${level}`),
    [t],
  );

  return {
    levelLabel,
    midLabel: t("scope.space"),
    midLabelPlural: t("scope.spaces"),
    midPlaceholder: t("scope.selectSpace"),
  };
}
