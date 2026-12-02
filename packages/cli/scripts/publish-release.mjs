#!/usr/bin/env node
/**
 * Publish the seven packages, in the only order that works, and prove each one
 * landed.
 *
 * 🚨 **Never trust npm's exit code on a write.** `npm unpublish` printed its
 * success line, logged `info ok` and exited 0 three times in a row while
 * removing nothing, because the registry answers write endpoints with 404 rather
 * than 401 when you lack access, and npm reads that 404 as a completed
 * operation. A publish that silently no-ops looks identical to one that worked
 * until somebody's install fails. So every publish here is confirmed against the
 * registry afterwards, and the confirmation is not "the version exists" but
 * "the bytes the registry will serve are the bytes we packed": we compare npm's
 * own `dist.integrity` against the sha512 of the tarball we uploaded.
 *
 * ⚠️ ORDER IS LOAD-BEARING. The wrapper declares the platform packages as
 * OPTIONAL dependencies, and an optional dependency that cannot resolve fails
 * SILENTLY. Publish the wrapper first and every install between the two
 * publishes gets a working `harbor` command with no binary behind it.
 *
 * Dry run by default. `--publish` is the only thing that writes, and it is safe
 * to re-run after an interrupted release: see the resume note in `main()`.
 *
 * 🆕 `--stage` switches the write from `npm publish` to `npm stage publish`, so
 * the bytes land in the registry WITHOUT becoming installable until a human
 * approves them with 2FA. See the staging note above `stagedEntries()`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PACKAGE, TARGETS } from './build-packages.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = '@gethrbr';
const REGISTRY = 'https://registry.npmjs.org';
const outDir = join(root, 'dist-packages');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

const DRY = !process.argv.includes('--publish');

/**
 * 🔒 **Stage instead of publish, so CI cannot reach a user by itself.**
 *
 * `npm stage publish` uploads the tarball and holds it: `npm view` does not
 * serve it, `npm install` cannot resolve it, and it becomes real only when
 * someone runs `npm stage approve <id>`, which npm gates behind 2FA. The trust
 * relationship CI authenticates with can then be narrowed to
 * `--allow-stage-publish`, at which point a compromised workflow can produce a
 * candidate and nothing else.
 *
 * ⚠️ **A staged version OCCUPIES its version slot.** npm refuses to publish or
 * re-stage a version that is already staged, so an abandoned stage BLOCKS that
 * number until someone rejects it. That is why `classify` grows a fourth
 * outcome rather than reusing `conflict`: the remedy is different (reject, then
 * re-run) and a message that names the wrong one costs an afternoon.
 *
 * ⚠️ **The dist-tag is frozen at stage time.** `--tag` cannot be changed on a
 * staged version; changing it means reject and re-stage.
 */
const STAGE = process.argv.includes('--stage');

/**
 * 🔑 The dist-tag, and why it is not always `latest`.
 *
 * Trusted publishing is configured per package on a settings page, and a package
 * that has never been published has no settings page. So the seven names have to
 * be created by a human before CI can ever publish them — a chicken-and-egg
 * every project adopting OIDC pays once.
 *
 * That bootstrap publish comes from a laptop, which is precisely the trusted
 * root this release exists to eliminate. `--tag rc` is how the two are
 * reconciled: the names get created, but `latest` keeps pointing at the last
 * CI-built release, so nothing a user installs by default was compiled on
 * somebody's Mac. Publish the bootstrap as a prerelease under `rc`, configure
 * trusted publishing, log out, then let CI publish the real version to `latest`.
 *
 * ⚠️ The TAG is not sufficient on its own, and reading it as if it were is a
 * mistake worth naming here. A dist-tag only decides what a bare `npm i <pkg>`
 * resolves. A plain version like `0.4.0` published under `rc` is still matched by
 * `^0.4.0`, `0.x` and `*`, so an ordinary range install would happily pull the
 * laptop build. Keeping a build out of every range needs the VERSION itself to be
 * a prerelease (`0.4.0-rc.0`), which semver excludes from non-prerelease ranges.
 * Use both.
 */
const tagArg = process.argv.indexOf('--tag');
const TAG = tagArg !== -1 ? process.argv[tagArg + 1] : 'latest';
if (tagArg !== -1 && (TAG === undefined || TAG.startsWith('--'))) {
  console.error('--tag needs a value, e.g. --tag rc');
  process.exit(2);
}

/** npm's `dist.integrity` is `sha512-<base64 of the tarball digest>`. */
export function tarballIntegrity(tgz) {
  return `sha512-${createHash('sha512').update(readFileSync(tgz)).digest('base64')}`;
}

/**
 * The digest a STAGED entry is identified by.
 *
 * ⚠️ sha1, and not because we chose it. `npm stage list` reports `shasum` and
 * no sha512, so this is the only digest the two sides can compare while a
 * package is staged. It is weaker than the `integrity` check used for published
 * packages, and it is not the last word: `approve-release.mjs` downloads the
 * staged tarball and verifies the real bytes before anything is approved. This
 * comparison exists to make the STAGE step resumable, not to be the security
 * property.
 */
export function tarballShasum(tgz) {
  return createHash('sha1').update(readFileSync(tgz)).digest('hex');
}

/**
 * The registry's document for one exact version, or null when it has none.
 *
 * Exported and version-parameterised so `approve-release.mjs` confirms an
 * approval against the same endpoint and the same 404-means-absent reading,
 * rather than growing a second slightly-different copy.
 */
export async function fetchVersionDoc(name, wanted) {
  const res = await fetch(`${REGISTRY}/${name.replaceAll('/', '%2f')}/${wanted}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry returned ${res.status} for ${name}@${wanted}`);
  return await res.json();
}

/** Is this exact version already on the registry? Returns the version doc, or null. */
async function alreadyPublished(name) {
  return fetchVersionDoc(name, version);
}

/**
 * The confirmation step, and the budget it actually needs.
 *
 * npm can take minutes to serve a package it has accepted ("Your package is
 * being processed and may take a few minutes to become available"). So the
 * budget is in minutes, with progress printed while waiting. If it still runs
 * out, rerun the failed job: packages already on npm are skipped.
 */
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;
const CONFIRM_POLL_MS = 10 * 1000;

async function confirmPublished(name, expectedIntegrity) {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let waiting = false;
  for (;;) {
    const doc = await alreadyPublished(name);
    if (doc !== null) {
      if (waiting) process.stdout.write('\n');
      const served = doc.dist?.integrity;
      if (served !== expectedIntegrity) {
        throw new Error(
          `${name}@${version} is on the registry but the bytes differ.\n` +
            `  uploaded ${expectedIntegrity}\n  serving  ${served}`
        );
      }
      return;
    }
    if (Date.now() >= deadline) break;
    if (!waiting) {
      process.stdout.write(`    ${name} is still being processed `);
      waiting = true;
    }
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, CONFIRM_POLL_MS));
  }
  if (waiting) process.stdout.write('\n');
  throw new Error(
    `${name}@${version} is NOT on the registry after ${CONFIRM_TIMEOUT_MS / 60000} minutes.\n` +
      `npm reported success; the registry disagrees. The wrapper was not published: it\n` +
      `would resolve nothing. Rerun this job; packages already on npm are skipped.`
  );
}

/**
 * What this account currently has staged, or `null` when the question could not
 * be asked.
 *
 * `null` is not "nothing staged". `npm stage list` needs a credential, and whether an
 * OIDC trust token can perform this READ (as opposed to `stage publish`, which
 * it is minted for) is not something this repo has proven. If the call fails we
 * do not get to conclude the slot is free; we attempt the stage and let npm
 * refuse it loudly, which costs a failed run and never a wrong one.
 */
function stagedEntries() {
  try {
    const out = execFileSync('npm', ['stage', 'list', '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
}

/** The staged entry for one name at THIS version, or null. */
export function stagedFor(entries, name) {
  if (entries === null) return null;
  return entries.find((e) => e.packageName === name && e.version === version) ?? null;
}

function pack(dir) {
  for (const f of readdirSync(dir)) if (f.endsWith('.tgz')) rmSync(join(dir, f));
  const out = execFileSync('npm', ['pack', '--json'], { cwd: dir, encoding: 'utf8' });
  return join(dir, JSON.parse(out)[0].filename);
}

/**
 * Decide what to do with every package before doing anything to any of them.
 *
 * Exported so a test can drive the three outcomes without touching the registry
 * or packing 435 MB.
 */
export function classify({ published, integrity }) {
  if (published === null) return 'publish';
  return published.dist?.integrity === integrity ? 'done' : 'conflict';
}

/**
 * The same decision when the write is a STAGE rather than a publish.
 *
 * Five outcomes, and the two new ones exist because a staged version occupies
 * its slot without being installable, which is a state `classify` has no word
 * for.
 *
 *   done            already LIVE with our bytes. Staging is moot; the release
 *                   already finished. Checked first, because a live version
 *                   outranks anything staged.
 *   conflict        already live with DIFFERENT bytes. Unrecoverable; bump.
 *   staged          already staged with our bytes. Skip, and let approve pick
 *                   it up. This is what makes an interrupted stage resumable.
 *   stage-conflict  staged with DIFFERENT bytes. Recoverable, unlike
 *                   `conflict`, but only by `npm stage reject <id>` first, so
 *                   it gets its own name and its own remedy.
 *   stage           nothing there. Upload it.
 *
 * `staged: null` means either nothing is staged OR the question could not be
 * asked (see `stagedEntries`). Both resolve to `stage`, and npm refuses a
 * duplicate stage loudly, so the ambiguity costs a failed run rather than a
 * wrong one.
 */
export function classifyStaged({ published, staged, integrity, shasum }) {
  if (published !== null) {
    return published.dist?.integrity === integrity ? 'done' : 'conflict';
  }
  if (staged !== null) {
    return staged.shasum === shasum ? 'staged' : 'stage-conflict';
  }
  return 'stage';
}

/**
 * Everything below is the SCRIPT. The guard is not ceremony: this file packs
 * 435 MB and talks to the registry, and `verify-release.mjs` cost 38 seconds a
 * test run by not having one.
 */
export async function main() {
  const order = [
    ...TARGETS.map((t) => ({ name: `${SCOPE}/${PACKAGE}-${t.name}`, dir: join(outDir, `${PACKAGE}-${t.name}`) })),
    { name: PACKAGE, dir: join(outDir, PACKAGE) },
  ];

  const verb = DRY ? 'DRY RUN' : STAGE ? 'STAGING' : 'PUBLISHING';
  console.log(`${verb}: ${PACKAGE} v${version} to dist-tag "${TAG}", ${order.length} packages\n`);

  // Asked ONCE, before the loop. Seven `npm stage list` calls would be seven
  // chances for a flake to look like an empty slot.
  const staged = STAGE ? stagedEntries() : null;
  if (STAGE && staged === null) {
    console.log(
      '  ⚠ could not read `npm stage list`, so already-staged packages cannot be\n' +
        '    detected. Nothing is assumed free: npm refuses a duplicate stage, so a\n' +
        '    re-run of a half-staged release will fail loudly rather than resume.\n'
    );
  }

  // Pack EVERYTHING before writing ANYTHING. Two separate reasons, both load-bearing:
  //
  //   1. The decision for the release as a whole needs every package's decision.
  //      Discovering at package 7 that something is wrong, having already written
  //      six, is the half-published state this file exists to prevent.
  //   2. Deciding a single package needs the digest of the tarball we WOULD
  //      upload, which means packing it first. `npm pack` is byte-reproducible
  //      (two packs of one unchanged directory give the same sha512), so that
  //      digest identifies "this exact build" against what the registry serves.
  const plan = [];
  for (const { name, dir } of order) {
    const tgz = pack(dir);
    const integrity = tarballIntegrity(tgz);
    const shasum = tarballShasum(tgz);
    const published = await alreadyPublished(name);
    const stagedEntry = STAGE ? stagedFor(staged, name) : null;
    plan.push({
      name,
      dir,
      tgz,
      integrity,
      shasum,
      stagedEntry,
      size: (statSync(tgz).size / 1024 / 1024).toFixed(1),
      action: STAGE
        ? classifyStaged({ published, staged: stagedEntry, integrity, shasum })
        : classify({ published, integrity }),
      served: published?.dist?.integrity,
    });
  }

  // 🔒 A staged version holds its slot without being installable, so this is
  // recoverable where `conflict` is not — but only by rejecting first, and the
  // stage id is the one thing the operator needs to do that.
  const stageConflicts = plan.filter((p) => p.action === 'stage-conflict');
  if (stageConflicts.length > 0) {
    console.error(`  ✗ ${stageConflicts.length} package(s) are STAGED at ${version} with DIFFERENT bytes:\n`);
    for (const c of stageConflicts) {
      console.error(`      ${c.name}@${version}  stage id ${c.stagedEntry.id}`);
      console.error(`        staged shasum   ${c.stagedEntry.shasum}`);
      console.error(`        we would upload ${c.shasum}`);
      console.error(`        npm stage reject ${c.stagedEntry.id}`);
    }
    console.error('\n  Reject those, then re-run. Nothing was uploaded.');
    process.exit(1);
  }

  // 🔒 A published version is IMMUTABLE. If the registry already holds these
  // coordinates with different bytes, then whatever is in dist-packages/ is not
  // what was published, and no amount of retrying reconciles the two.
  const conflicts = plan.filter((p) => p.action === 'conflict');
  if (conflicts.length > 0) {
    console.error(`  ✗ ${conflicts.length} package(s) exist at ${version} with DIFFERENT bytes:\n`);
    for (const c of conflicts) {
      console.error(`      ${c.name}@${version}`);
      console.error(`        registry serves ${c.served}`);
      console.error(`        we would upload ${c.integrity}`);
    }
    console.error('\n  A published version cannot be replaced. Bump the version and rebuild.');
    process.exit(1);
  }

  // 🔑 RESUMABLE, and it has to be.
  //
  // The first version of this script refused outright the moment any name was
  // taken. That turned an interrupted release — a fumbled 2FA code, a dropped
  // upload on a 192 MB push — into one that could not be finished, only abandoned
  // and re-versioned. With npm 2FA set to `auth-and-writes` every one of these
  // seven publishes is an interactive challenge, so "interrupted partway" is the
  // EXPECTED failure here, not an exotic one.
  //
  // Skipping is safe only because the skip is bytes-equal, not name-equal: a
  // package is passed over when the registry is already serving the exact tarball
  // this build produces, and any other state is the loud conflict above.
  const done = plan.filter((p) => p.action === 'done' || p.action === 'staged');
  const already = plan.filter((p) => p.action === 'staged').length > 0 ? 'staged' : 'published';
  console.log(
    done.length === 0
      ? `  ✓ all ${order.length} names are free at v${version}\n`
      : `  ↩ resuming — ${done.length}/${order.length} already ${already} at v${version}, bytes match\n`
  );

  /** Returns true if bytes were actually uploaded and therefore need confirming. */
  function upload(p) {
    if (p.action === 'done') {
      console.log(`  = ${p.name} already published, bytes match, skipping`);
      return false;
    }
    if (p.action === 'staged') {
      console.log(`  = ${p.name} already staged, bytes match, skipping  (${p.stagedEntry.id})`);
      return false;
    }
    if (DRY) {
      const what = STAGE ? 'stage' : 'publish';
      console.log(`  would ${what} ${p.name}@${version} → ${TAG}  ${p.size} MB  ${p.integrity.slice(0, 24)}…`);
      return false;
    }
    process.stdout.write(`  ${STAGE ? 'staging' : 'publishing'} ${p.name} (${p.size} MB) … `);
    // `inherit`, including STDIN. In CI the credential comes from OIDC and npm
    // asks nothing, but a human publish under `auth-and-writes` is challenged for
    // a one-time password, and a publish that cannot read stdin fails that
    // challenge with no way to answer it.
    const argv = STAGE
      ? ['stage', 'publish', p.tgz, '--access', 'public', '--tag', TAG]
      : ['publish', p.tgz, '--access', 'public', '--tag', TAG];
    execFileSync('npm', argv, { cwd: p.dir, stdio: 'inherit' });
    return true;
  }

  // 🔑 UPLOAD IN ORDER, CONFIRM IN A SECOND PASS.
  //
  // Confirming inline after each upload serialises every propagation wait behind
  // the next upload, which is both slow and exactly how the 0.4.0 release died:
  // package one was still being processed when its own confirmation gave up.
  // Batching the waits means that by the time the sixth upload finishes, the
  // first has had minutes to appear, and most confirmations return instantly.
  //
  // ⚠️ The wrapper is still strictly last, and still goes up only after all six
  // platform packages are CONFIRMED rather than merely uploaded. That ordering is
  // the whole safety property: the wrapper declares them as OPTIONAL
  // dependencies, and an optional dependency that cannot resolve fails SILENTLY,
  // so a wrapper published against platforms that never landed is a working
  // `harbor` command with no binary behind it.
  const platforms = plan.slice(0, -1);
  const wrapper = plan[plan.length - 1];

  // The split above is positional, so it is one careless edit to `order` away
  // from publishing the wrapper into the middle and silently losing the property
  // the comment just claimed. Assert it rather than trust it.
  if (wrapper.name !== PACKAGE || platforms.length !== TARGETS.length) {
    throw new Error(
      `publish order is wrong: expected ${TARGETS.length} platform packages then ${PACKAGE}, ` +
        `got ${platforms.length} then ${wrapper.name}`
    );
  }

  // 🆕 **Under `--stage` the ordering property MOVES rather than disappears.**
  // Nothing staged is installable, so no user can observe a wrapper without its
  // platforms and the upload order stops mattering here. The window it was
  // protecting now opens at APPROVE time instead, which is why the assertion
  // above stays (the shape is still the shape) and why `approve-release.mjs`
  // carries the ordering rather than a human clicking through npm's web UI.
  if (STAGE) {
    const uploaded = plan.filter((p) => upload(p));
    if (uploaded.length > 0) {
      const after = stagedEntries();
      if (after === null) {
        console.log(
          '\n  ⚠ NOT CONFIRMED. `npm stage list` could not be read, so this run cannot\n' +
            '    prove the uploads landed, only that npm exited 0 — which this file\n' +
            '    exists to distrust. `approve-release.mjs` re-checks every byte before\n' +
            '    approving, so nothing unverified can reach a user; but treat this run\n' +
            '    as unconfirmed rather than green.'
        );
      } else {
        for (const p of uploaded) {
          const entry = stagedFor(after, p.name);
          if (entry === null) throw new Error(`${p.name}@${version} is not in \`npm stage list\` after staging.`);
          if (entry.shasum !== p.shasum) {
            throw new Error(
              `${p.name}@${version} is staged but the bytes differ.\n` +
                `  uploaded ${p.shasum}\n  staged   ${entry.shasum}`
            );
          }
          console.log(`  ✓ ${p.name} staged, bytes match  (${entry.id})`);
        }
      }
    }
    console.log(
      DRY
        ? '\nDry run only. Re-run with --publish --stage.'
        : `\n${PACKAGE} v${version} STAGED, not published. Nothing is installable yet.\n` +
            `Approve it with 2FA from a trusted machine:\n\n` +
            `    npm run approve:release\n`
    );
    return;
  }

  const pending = platforms.filter((p) => upload(p));
  for (const p of pending) {
    await confirmPublished(p.name, p.integrity);
    console.log(`  ✓ ${p.name} confirmed on registry, bytes match`);
  }

  if (upload(wrapper)) {
    await confirmPublished(wrapper.name, wrapper.integrity);
    console.log(`  ✓ ${wrapper.name} confirmed on registry, bytes match`);
  }

  console.log(DRY ? '\nDry run only. Re-run with --publish.' : `\n${PACKAGE} v${version} published.`);
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
