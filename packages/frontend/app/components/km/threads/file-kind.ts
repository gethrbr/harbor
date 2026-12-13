/**
 * Which files the app shows itself, in the file view beside the chat, and how:
 * Markdown rendered, CSV as a table, PNG, JPEG, GIF and WebP as the image, and
 * any other text or code file as lines. A PDF, video, sound, other image types
 * and known binary formats are left to the system's own app, and so is a path
 * with no extension (most often a folder), unless it is a well-known
 * extensionless file such as a Makefile.
 */

export type FileViewKind = "markdown" | "csv" | "image" | "code";

const MARKDOWN = /\.(md|markdown|mdx|mdown)$/i;
const CSV = /\.csv$/i;
/** The images the app reads (`fileImage`). Never SVG: it is shown as text. */
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
/** What the system's viewer opens, or a format that is never text. */
const ELSEWHERE =
  /\.(pdf|heic|heif|tiff?|bmp|avif|ico|icns|psd|mp4|mov|m4v|webm|mkv|avi|mp3|m4a|wav|aac|flac|ogg|aiff?|zip|gz|tgz|bz2|xz|7z|rar|tar|dmg|pkg|exe|dll|so|dylib|a|o|class|jar|wasm|bin|woff2?|ttf|otf|eot|sqlite3?|db|docx?|xlsx?|pptx?|key|pages|numbers|sketch|fig|pyc|node)$/i;
/** Files with no extension that are text. */
const BARE_TEXT =
  /^(Makefile|GNUmakefile|Dockerfile|Containerfile|Procfile|Gemfile|Rakefile|Brewfile|Justfile|Vagrantfile|Caddyfile|LICENSE|LICENCE|NOTICE|README|CHANGELOG|AUTHORS|CODEOWNERS|VERSION)$/i;

/** How the file view shows `path`, or null when another app should open it. */
export function fileViewKind(path: string): FileViewKind | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === "") return null;
  if (MARKDOWN.test(name)) return "markdown";
  if (CSV.test(name)) return "csv";
  if (IMAGE.test(name)) return "image";
  if (ELSEWHERE.test(name)) return null;
  // ".env", "a.ts", ".env.local": a dot after the first character, or a dotfile.
  if (name.includes(".")) return "code";
  return BARE_TEXT.test(name) ? "code" : null;
}
