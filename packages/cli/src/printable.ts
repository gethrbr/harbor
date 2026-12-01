// Text Harbor did not write, made safe to print in the person's
// terminal. The hooks' own copy (`hooks/_printable.mjs`), so a name the CLI prints is
// cleaned exactly as the hooks clean it; imported the way `guardrail-rules.ts` imports the
// guardrail modules, which the compiled binary bundles with the rest.

// @ts-expect-error - a plain `.mjs` hook module with no types, typed by the interface below.
// `../hooks/`: the package-root build output, from both `src/` and `dist/`, as in
// `guardrail-rules.ts`. One line, so the directive stays on it.
// prettier-ignore
import * as untypedPrintable from '../hooks/_printable.mjs';

interface PrintableModule {
  printable(raw: unknown): string;
  printableLines(raw: unknown): string;
}

const printableModule = untypedPrintable as PrintableModule;

/** One line, no escape code left, whitespace flattened. For a name or a short value. */
export const printable = printableModule.printable;

/** Every line kept, no escape code left. For a message of several lines. */
export const printableLines = printableModule.printableLines;
