#!/usr/bin/env node
/**
 * Development only: give the Harbor app on this machine one of the made-up
 * fixture snapshots, so the knowledge manager's screens show a known story
 * without scanning a real Mac.
 *
 *   npm run km:dev-data -w harborloop            four agents (snapshot.multi.json)
 *   npm run km:dev-data -w harborloop -- solo    Claude Code alone (snapshot.solo.json)
 *
 * It posts through the same path as `harbor knowledge --send` (local sign-in
 * only), so it replaces whatever scan the signed-in app holds. That is why it
 * runs only with HARBOR_HOME set to a scratch home outside ~/.harbor, signed in
 * to a dev app (see src/knowledge/dev-data-guard.ts):
 *
 *   HARBOR_HOME=/tmp/harbor-dev npm run km:dev-data -w harborloop
 *
 * Runs under tsx (see the npm script), which lets it import the CLI's source.
 */
import { readFile } from 'node:fs/promises';

import { sendLine } from '../src/commands/knowledge.js';
import { checkDevDataHome } from '../src/knowledge/dev-data-guard.js';
import { sendSnapshot } from '../src/knowledge/send.js';

const guard = checkDevDataHome(process.env);
if (!guard.ok) {
  process.stderr.write(`${guard.message}\n`);
  process.exit(2);
}

const STORIES = ['multi', 'solo'];

const story = process.argv[2] ?? 'multi';
if (!STORIES.includes(story)) {
  process.stderr.write(`km:dev-data: "${story}" is not a story. Use multi (four agents) or solo (Claude Code alone).\n`);
  process.exit(2);
}

const fixture = new URL(`../../backend/src/knowledge/__fixtures__/snapshot.${story}.json`, import.meta.url);
const snapshot = JSON.parse(await readFile(fixture, 'utf8'));
const sent = await sendSnapshot({ snapshot });
process.stdout.write(`${sendLine(sent)}\n`);
process.exit(sent.kind === 'ok' ? 0 : 1);
