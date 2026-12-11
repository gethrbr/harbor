/**
 * The part of `rtf-parser` the text extractor uses. The package ships no
 * types. A document is a tree: groups and paragraphs hold `content`, and the
 * spans at the leaves hold the text in `value`.
 */
declare module 'rtf-parser' {
  namespace parse {
    interface RtfNode {
      value?: string;
      content?: RtfNode[];
    }

    interface RtfDocument {
      content: RtfNode[];
    }

    type ParseDone = (error: Error | null, document: RtfDocument) => void;
  }

  const parse: {
    /** Parses a whole RTF string and calls `done` once with the document. */
    string(rtf: string, done: parse.ParseDone): void;
  };

  export = parse;
}
