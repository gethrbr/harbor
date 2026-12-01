# `@harbor/ai`

The model chokepoint. Every model call and every embedding the backend makes goes through this
package: provider selection, `generateCompletion` / `generateStructuredObject`, embeddings (the
MiniLM model that runs on this machine, or a provider's model the caller names), and the masking
that keeps secrets and personal identifiers out of what a model sees.

It is not an MCP server: that lives in `packages/mcp-server`.

## What's in it

| Area | Entry point |
|---|---|
| Provider registry and model constants | `lib/provider-registry.ts`, `lib/constants/ai-models.ts` |
| Model calls | `lib/llm.ts` (the only file allowed to import the AI SDK) |
| Embeddings | `lib/embeddings.ts`, `lib/local-embeddings.ts` |
| Secret and PII masking | `lib/secret-patterns.ts`, `lib/pii-detect.ts`, `lib/pii-masking.ts`, `lib/pii-posture.ts` |
| Prompt-injection defences | `lib/security.ts` |
| Spend seam | `lib/meter-hooks.ts`: a hook an edition that bills for model use registers; this one registers none |

## Traps

1. `package.json` resolves to `dist/`, so the backend type-checks against the last build.
   After editing anything here, run `rm -rf dist && npx tsc` in this package before trusting a
   backend `tsc --noEmit`.
2. Backend jest maps `^@harbor/ai$` to a hand-written mock. No backend test loads the real
   package, so behaviour changes here need tests here.
3. `tsconfig.json` sets `noUnusedLocals: false`, so `tsc` does not report an unused constant,
   interface or import. `npm run lint` does.

## Commands

```bash
npm run build       # tsc → dist/  (after any source change)
npm run typecheck   # tsc --noEmit
npm test            # jest
npm run lint        # eslint src
```
