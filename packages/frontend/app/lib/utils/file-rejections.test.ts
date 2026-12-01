import { ErrorCode, type FileRejection } from "react-dropzone";
import { describe, expect, it } from "vitest";

import { describeRejectedFiles, type DropRules } from "./file-rejections";

const RULES: DropRules = {
  accept: {
    "text/markdown": [".md"],
    "text/plain": [".txt"],
    "application/pdf": [".pdf"],
  },
  maxSize: 10 * 1024 * 1024,
};

const reject = (name: string, ...codes: string[]): FileRejection => ({
  file: new File(["x"], name),
  errors: codes.map((code) => ({ code, message: code })),
});

const tooLarge = (name: string) => reject(name, ErrorCode.FileTooLarge);
const wrongType = (name: string) => reject(name, ErrorCode.FileInvalidType);

describe("describeRejectedFiles", () => {
  it("names a file over the size limit, in the dropzone's own units", () => {
    expect(describeRejectedFiles([tooLarge("notes.pdf")], RULES)).toBe(
      "notes.pdf is over 10 MB.",
    );
  });

  it("names a wrong type and offers the dropzone's own extensions", () => {
    expect(describeRejectedFiles([wrongType("design.sketch")], RULES)).toBe(
      "design.sketch isn't a file type Harbor reads. Use .md, .txt or .pdf.",
    );
  });

  it("names two and three files in one sentence", () => {
    expect(
      describeRejectedFiles([tooLarge("a.pdf"), tooLarge("b.pdf")], RULES),
    ).toBe("a.pdf and b.pdf are over 10 MB.");
    expect(
      describeRejectedFiles(
        [wrongType("a.psd"), wrongType("b.psd"), wrongType("c.psd")],
        RULES,
      ),
    ).toBe(
      "a.psd, b.psd and c.psd aren't file types Harbor reads. Use .md, .txt or .pdf.",
    );
  });

  it("names three and counts the rest", () => {
    const five = ["a", "b", "c", "d", "e"].map((n) => tooLarge(`${n}.pdf`));
    expect(describeRejectedFiles(five, RULES)).toBe(
      "a.pdf, b.pdf, c.pdf and 2 more are over 10 MB.",
    );
  });

  it("gives each reason its sentence, naming three across all of them", () => {
    expect(
      describeRejectedFiles(
        [
          tooLarge("big.pdf"),
          wrongType("a.psd"),
          wrongType("b.psd"),
          tooLarge("huge.pdf"),
          tooLarge("vast.pdf"),
        ],
        RULES,
      ),
    ).toBe(
      "a.psd and b.psd aren't file types Harbor reads. Use .md, .txt or .pdf. big.pdf and 2 more are over 10 MB.",
    );
  });

  it("counts a reason whose files the three names already ran past", () => {
    expect(
      describeRejectedFiles(
        [
          wrongType("a.psd"),
          wrongType("b.psd"),
          wrongType("c.psd"),
          tooLarge("big.pdf"),
        ],
        RULES,
      ),
    ).toBe(
      "a.psd, b.psd and c.psd aren't file types Harbor reads. Use .md, .txt or .pdf. 1 more file is over 10 MB.",
    );
  });

  // A wrong type cannot be read at any size, so that is the reason given.
  it("says the type, not the size, when a file is both", () => {
    expect(
      describeRejectedFiles(
        [reject("huge.psd", ErrorCode.FileTooLarge, ErrorCode.FileInvalidType)],
        RULES,
      ),
    ).toBe("huge.psd isn't a file type Harbor reads. Use .md, .txt or .pdf.");
  });

  it("says one at a time when a single-file dropzone gets several", () => {
    expect(
      describeRejectedFiles(
        [
          reject("a.md", ErrorCode.TooManyFiles),
          reject("b.md", ErrorCode.TooManyFiles),
        ],
        { ...RULES, maxFiles: 1 },
      ),
    ).toBe("a.md and b.md weren't added. Add one file at a time.");
  });

  it("drops the extension list when the dropzone accepts by MIME only", () => {
    expect(
      describeRejectedFiles([wrongType("notes.txt")], {
        accept: { "image/*": [] },
      }),
    ).toBe("notes.txt isn't a file type Harbor reads.");
  });

  it("falls back to a plain refusal for a reason it has no words for", () => {
    expect(
      describeRejectedFiles(
        [reject("empty.md", ErrorCode.FileTooSmall)],
        RULES,
      ),
    ).toBe("empty.md couldn't be added.");
  });
});
