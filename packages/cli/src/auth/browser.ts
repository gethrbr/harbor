import { execFile } from 'node:child_process';

/**
 * Open a URL in the platform's default browser. Best-effort by design.
 *
 * Not `cmd /c start` on Windows. A URL can carry `&`, an argument with no space
 * reaches cmd.exe unquoted, and cmd reads `&` as "and then run", so the browser
 * would get the URL cut short. `rundll32 url.dll,FileProtocolHandler` takes the
 * URL as data, with no shell between.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform
): [string, string[]] {
  if (platform === 'darwin') return ['open', [url]];
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

export function openBrowser(url: string): void {
  const [cmd, args] = browserCommand(url);
  // Detached and unref'd: on Linux `xdg-open` can outlive us, and an
  // un-detached child would keep the CLI's event loop alive after we exit.
  const child = execFile(cmd, args, () => undefined);
  child.unref();
}
