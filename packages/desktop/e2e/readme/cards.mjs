// README feature cards: node e2e/readme/cards.mjs <shots dir> <out dir>, run from packages/desktop
// after 99-readme-shots.spec.ts (README_SHOTS=1). Each card crops one screenshot (2880 x 1800)
// under a title; CHROME_EXE may name a Chromium when Playwright's own is not installed.

import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
const [shots, out] = process.argv.slice(2);
const W = 1600, H = 1000;
// [file, title, line, source image, x, y, w, h] in the screenshot's own pixels (2880 x 1800).
const CARDS = [
  ['card-switch', 'Switch agents mid-chat', 'Start on Codex, carry on in Claude Code. The rules come along.', 'code-hero.png', 666, 214, 1476, 1166],
  ['card-guardrails', 'Guardrails in every agent', 'git push --force is stopped before it runs, with your reason.', 'code-hero.png', 2237, 428, 619, 917],
  ['card-agents', 'Any agent, any model', 'Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode.', 'code-agents.png', 1261, 666, 1476, 976],
  ['card-diff', 'Review, then commit', 'The diff of every turn, committed without leaving the chat.', 'code-changes.png', 1827, 214, 1035, 1559],
  ['card-fix', 'Fix your rules once', 'See which agent misses which rule, and fix it for all of them.', 'app-to-fix.png', 512, 214, 1030, 476],
  ['card-blocked', 'Your blocked commands', 'Block a command, or hold it for you to say yes, in every agent.', 'app-blocked.png', 512, 321, 1488, 667],
];
const browser = await chromium.launch({ executablePath: process.env.CHROME_EXE });
try {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  for (const [file, title, line, src, x, y, w, h] of CARDS) {
    const scale = Math.min(1.15, (W - 144) / w);
    const avail = H - 268;
    const boxW = Math.round(w * scale), boxH = Math.round(Math.min(h * scale, avail + 60));
    // A short picture sits in the middle of what is left; a tall one runs off the bottom.
    const top = h * scale < avail - 60 ? Math.round(268 + (avail - boxH) / 2 - 10) : 268;
    const left = Math.round((W - boxW) / 2);
    const url = pathToFileURL(`${shots}/${src}`).href;
    const html = `<!doctype html><html><head><style>
      html,body{margin:0}
      .c{position:relative;width:${W}px;height:${H}px;overflow:hidden;font-family:-apple-system,"SF Pro Display",system-ui;
         background:radial-gradient(ellipse 80% 70% at 50% 100%,#1b1d21 0%,#0b0c0e 70%)}
      h1{position:absolute;left:0;right:0;top:66px;margin:0;text-align:center;color:#f5f5f6;font-size:56px;font-weight:600;letter-spacing:-1.2px}
      p{position:absolute;left:0;right:0;top:150px;margin:0;text-align:center;color:#8f949b;font-size:30px;letter-spacing:-.2px}
      .w{position:absolute;left:${left}px;top:${top}px;width:${boxW}px;height:${boxH}px;border-radius:22px;overflow:hidden;
         border:1.5px solid rgba(255,255,255,.12);box-shadow:0 30px 90px rgba(0,0,0,.7);background:#1a1a1a}
      .w img{position:absolute;left:${-x * scale}px;top:${-y * scale}px;width:${2880 * scale}px}
      </style></head><body><div class="c"><h1>${title}</h1><p>${line}</p><div class="w"><img src="${url}"></div></div></body></html>`;
    writeFileSync(`${out}/${file}.html`, html);
    await page.goto(pathToFileURL(`${out}/${file}.html`).href);
    await page.waitForLoadState('networkidle');
    await page.locator('.c').screenshot({ path: `${out}/${file}.png` });
  }
} finally { await browser.close(); }
