import type { DropRules } from "@/lib/utils/file-rejections";

/**
 * What a document upload may be: the two knowledge dropzones (the list and the
 * Add dialog) check a drop against this, and their refusal toast is worded
 * from it.
 *
 * MIRRORS what the backend can read, `extractTextFromBuffer` in
 * `text-extraction.service.ts`, and its 10MB multer limit in
 * `knowledge-source.routes.ts`. KEEP IN SYNC. The server matches on the
 * extension first; the MIME keys are here because react-dropzone
 * wants them and they help the file picker, and one of them can let through a
 * file the server then refuses (a `.log` the browser calls `text/plain`). That
 * refusal is toasted by the upload mutation, so it is never silent.
 */
export const KNOWLEDGE_UPLOAD_RULES = {
  accept: {
    "text/markdown": [".md", ".markdown", ".mdc"],
    "text/plain": [".txt"],
    "text/csv": [".csv"],
    "application/pdf": [".pdf"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [
      ".docx",
    ],
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [
      ".xlsx",
    ],
    "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      [".pptx"],
    "text/html": [".html", ".htm"],
  },
  maxSize: 10 * 1024 * 1024,
} satisfies DropRules;
