// One writer for "this filter lives in the URL".
//
// `replace: true` is load-bearing: a filter is a lens on one destination, not a
// place you travelled to, so it replaces the history entry it came from and
// Back still means "the page before this one".

import { useCallback, useEffect, useRef, useState } from "react";

import { useSearchParams } from "react-router";

export interface UrlFilter {
  /** The raw param value, or undefined when absent. Callers parse/validate. */
  readonly value: string | undefined;
  /** Write it, or drop it from the URL entirely when given `null`/`""`. */
  readonly set: (next: string | null) => void;
  readonly clear: () => void;
}

/**
 * A single search param as state.
 *
 * One write per event. `useSearchParams` builds its next value from the
 * `searchParams` captured in the current render, so two writes in one event
 * both start from the same stale snapshot and the second navigation wins.
 * To change two params together, write them in one updater (see `writeParams`
 * in `_knowledge/use-knowledge-list.ts`).
 *
 * `legacyName` is the param's old name, still read so old links land: the new
 * name wins when both are present, and any write drops the old one.
 */
export function useUrlFilter(name: string, legacyName?: string): UrlFilter {
  const [searchParams, setSearchParams] = useSearchParams();

  const set = useCallback(
    (next: string | null) =>
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (legacyName) params.delete(legacyName);
          if (next) params.set(name, next);
          else params.delete(name);
          return params;
        },
        { replace: true },
      ),
    [name, legacyName, setSearchParams],
  );

  const legacyValue = legacyName ? searchParams.get(legacyName) : null;

  return {
    value: searchParams.get(name) ?? legacyValue ?? undefined,
    set,
    clear: useCallback(() => set(null), [set]),
  };
}

/** How long the URL trails a search box, so a param is not one write per key. */
export const URL_QUERY_DEBOUNCE_MS = 300;

/**
 * A search box whose words live in the `name` search param.
 *
 * The box is local and the URL follows it once typing pauses, so narrowing
 * stays instant. The effect depends on the two strings and reads the writer
 * from a ref, so an unrelated re-render does not restart the debounce.
 */
export function useUrlQuery(name: string): [string, (next: string) => void] {
  const { value, set } = useUrlFilter(name);
  const [query, setQuery] = useState(value ?? "");
  const write = useRef(set);
  write.current = set;

  useEffect(() => {
    if ((value ?? "") === query) return;
    const id = setTimeout(
      () => write.current(query || null),
      URL_QUERY_DEBOUNCE_MS,
    );
    return () => clearTimeout(id);
  }, [query, value]);

  return [query, setQuery];
}
