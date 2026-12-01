// Background labelling: help kinds, action guards, rule cards and path anchors.

import {
  ACTION_GUARD_LABEL_VERSION,
  labelActionGuards,
  type ActionGuardAction,
  type ActionGuardLabel,
} from '@/lib/kg/action-guard-label';
import { type RecallPrincipal } from '@/lib/kg/atom-acl';
import { HELP_KIND_LABEL_VERSION, labelHelpKinds } from '@/lib/kg/help-kind';
import {
  PATH_ANCHOR_BATCH,
  PATH_ANCHOR_SWEEP_LIMIT,
  anchorsFor,
  atomNeedsPathAnchors,
} from '@/lib/kg/path-anchors';
import { RULE_CARD_VERSION, writeRuleCards } from '@/lib/kg/rule-card';
import { workspacePii } from '@/lib/kg/workspace-people';
import { KG_SCHEMA_VERSION, isSeedAtom } from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';

import {
  ACTION_GUARD_SWEEP_LIMIT,
  atomNeedsActionGuard,
  MAX_ACTION_GUARD_RULES,
  ACTION_GUARD_MODE_ORDER,
  HELP_KIND_SWEEP_LIMIT,
  RULE_CARD_SWEEP_LIMIT,
  atomNeedsHelpKind,
  atomNeedsCard,
} from './render';
import type { ActionGuardRule } from './render';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Label the workspace's live rules and facts that
 * have no help kind yet, up to `limit` a run (twenty a model call). The
 * steady state and the backfill are the same pass: a new or edited atom has
 * no label until the next sweep, and ranks as it always has until then.
 *
 * Written the embedding backfill's way: new atom objects under the CAS load,
 * re-checked there, so a concurrent edit is never handed the label of the
 * text it replaced.
 */
export async function labelWorkspaceHelpKinds(
  this: KnowledgeGraphService,
  workspaceId: string,
  opts: { limit?: number } = {}
): Promise<{ missing: number; labelled: number }> {
  const loaded = await this.loadWorkspaceManifest(workspaceId);
  if (!loaded) return { missing: 0, labelled: 0 };
  const targets = loaded.manifest.atoms.filter(atomNeedsHelpKind);
  if (targets.length === 0) return { missing: 0, labelled: 0 };

  const batch = targets.slice(0, opts.limit ?? HELP_KIND_SWEEP_LIMIT);
  const usageActor = await resolveWorkspaceUsageActor(workspaceId);
  const labels = await labelHelpKinds({
    items: batch.map((atom) => ({ id: atom.id, body: atom.body })),
    pii: await workspacePii(workspaceId),
    meter: usageActor
      ? { workspaceId, userId: usageActor, feature: 'kg_label' }
      : undefined,
  });
  if (labels.size === 0) return { missing: targets.length, labelled: 0 };
  const labelledBody = new Map(batch.map((atom) => [atom.id, atom.body]));

  let labelled = 0;
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'help-kind-label',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            workspaceId,
            updatedAt: new Date().toISOString(),
            atoms: [],
          },
          atomWrites: [],
          noChange: true,
        };
      }
      labelled = 0;
      const atoms = prev.atoms.map((atom) => {
        const helpKind = labels.get(atom.id);
        if (
          helpKind &&
          atomNeedsHelpKind(atom) &&
          atom.body === labelledBody.get(atom.id)
        ) {
          labelled++;
          return { ...atom, helpKind, helpKindV: HELP_KIND_LABEL_VERSION };
        }
        return atom;
      });
      if (labelled === 0) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  logger.info('[kg] help-kind sweep', {
    workspaceId,
    missing: targets.length,
    labelled,
  });
  return { missing: targets.length, labelled };
}

/**
 * Label the workspace's live rules
 * that have no action-guard label yet, up to `limit` a run (eight a model
 * call). Written like `labelWorkspaceHelpKinds`, re-checked under the CAS
 * load, so an edit is never handed the label of the text it replaced.
 */
export async function labelWorkspaceActionGuards(
  this: KnowledgeGraphService,
  workspaceId: string,
  opts: { limit?: number } = {}
): Promise<{ missing: number; labelled: number }> {
  const loaded = await this.loadWorkspaceManifest(workspaceId);
  if (!loaded) return { missing: 0, labelled: 0 };
  const targets = loaded.manifest.atoms.filter(atomNeedsActionGuard);
  if (targets.length === 0) return { missing: 0, labelled: 0 };

  const batch = targets.slice(0, opts.limit ?? ACTION_GUARD_SWEEP_LIMIT);
  const usageActor = await resolveWorkspaceUsageActor(workspaceId);
  const labels = await labelActionGuards({
    items: batch.map((atom) => ({ id: atom.id, body: atom.body })),
    pii: await workspacePii(workspaceId),
    meter: usageActor
      ? { workspaceId, userId: usageActor, feature: 'kg_label' }
      : undefined,
  });
  if (labels.size === 0) return { missing: targets.length, labelled: 0 };
  const labelledBody = new Map(batch.map((atom) => [atom.id, atom.body]));

  let labelled = 0;
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'action-guard-label',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            workspaceId,
            updatedAt: new Date().toISOString(),
            atoms: [],
          },
          atomWrites: [],
          noChange: true,
        };
      }
      labelled = 0;
      const atoms = prev.atoms.map((atom) => {
        if (!labels.has(atom.id)) return atom;
        if (
          !atomNeedsActionGuard(atom) ||
          atom.body !== labelledBody.get(atom.id)
        ) {
          return atom;
        }
        labelled++;
        return {
          ...atom,
          actionGuard: labels.get(atom.id) ?? null,
          actionGuardV: ACTION_GUARD_LABEL_VERSION,
        };
      });
      if (labelled === 0) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  logger.info('[kg] action-guard sweep', {
    workspaceId,
    missing: targets.length,
    labelled,
  });
  return { missing: targets.length, labelled };
}

/**
 * The workspace's rules that govern `action`, read by label for the moment an agent takes
 * it. No ranking, so nothing that governs the action can be ranked out. Same corpus
 * hygiene and Space filter as recall (`filterWorkspaceAtomsByScope`), so a Space the
 * caller cannot read stays out. Ordered ask, never, step, then oldest first, at most
 * {@link MAX_ACTION_GUARD_RULES}. `labelled` says whether the workspace has any
 * label at all, so a caller can tell "no rule governs this" from "the sweep has not
 * run yet".
 */
export async function actionGuardRules(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    principal: RecallPrincipal;
    action: ActionGuardAction;
  }
): Promise<{ rules: ActionGuardRule[]; labelled: boolean }> {
  const loaded = await this.loadWorkspaceManifestForRecall(
    args.workspaceId,
    args.principal
  );
  const atoms = (loaded?.manifest.atoms ?? []).filter((a) => !isSeedAtom(a));
  const scoped = this.filterWorkspaceAtomsByScope(atoms, {
    workspaceId: args.workspaceId,
    spaceId: args.spaceId ?? undefined,
  });
  const labelled = scoped.some(
    (a) => a.type === 'convention' && a.actionGuard !== undefined
  );
  const rules = scoped
    .filter(
      (a): a is typeof a & { actionGuard: ActionGuardLabel } =>
        a.type === 'convention' &&
        !a.reverted &&
        a.actionGuard !== undefined &&
        a.actionGuard !== null &&
        a.actionGuard.actions.includes(args.action)
    )
    .sort(
      (a, b) =>
        ACTION_GUARD_MODE_ORDER[a.actionGuard.mode] -
          ACTION_GUARD_MODE_ORDER[b.actionGuard.mode] ||
        new Date(a.created).getTime() - new Date(b.created).getTime()
    )
    .slice(0, MAX_ACTION_GUARD_RULES)
    .map((a) => ({
      id: a.id,
      body: a.body.trim(),
      mode: a.actionGuard.mode,
      names: a.actionGuard.names,
    }));
  return { rules, labelled };
}

/**
 * Card the workspace's live rules and facts
 * that have no card yet, up to `limit` a run (twenty a model call). Written
 * like `labelWorkspaceHelpKinds`, re-checked under the CAS load, so an edit
 * is never handed the card of the text it replaced.
 */
export async function writeWorkspaceRuleCards(
  this: KnowledgeGraphService,
  workspaceId: string,
  opts: { limit?: number } = {}
): Promise<{ missing: number; carded: number }> {
  const loaded = await this.loadWorkspaceManifest(workspaceId);
  if (!loaded) return { missing: 0, carded: 0 };
  const targets = loaded.manifest.atoms.filter(atomNeedsCard);
  if (targets.length === 0) return { missing: 0, carded: 0 };

  const batch = targets.slice(0, opts.limit ?? RULE_CARD_SWEEP_LIMIT);
  const usageActor = await resolveWorkspaceUsageActor(workspaceId);
  const cards = await writeRuleCards({
    items: batch.map((atom) => ({ id: atom.id, body: atom.body })),
    pii: await workspacePii(workspaceId),
    meter: usageActor
      ? { workspaceId, userId: usageActor, feature: 'kg_label' }
      : undefined,
  });
  // The body each card was written from, for the re-check under the lock.
  const written = new Map<string, { body: string; card: string }>();
  for (const atom of batch) {
    const card = cards.get(atom.id);
    if (card) written.set(atom.id, { body: atom.body, card });
  }
  if (written.size === 0) return { missing: targets.length, carded: 0 };

  let stamped = 0;
  await this.mutateWorkspaceManifest({
    workspaceId,
    writerType: 'rule-card',
    mutator: (prev) => {
      if (!prev) {
        return {
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            workspaceId,
            updatedAt: new Date().toISOString(),
            atoms: [],
          },
          atomWrites: [],
          noChange: true,
        };
      }
      stamped = 0;
      const atoms = prev.atoms.map((atom) => {
        const next = written.get(atom.id);
        if (next && atomNeedsCard(atom) && atom.body === next.body) {
          stamped++;
          return { ...atom, card: next.card, cardV: RULE_CARD_VERSION };
        }
        return atom;
      });
      if (stamped === 0) return { next: prev, atomWrites: [], noChange: true };
      return {
        next: { ...prev, atoms, updatedAt: new Date().toISOString() },
        atomWrites: [],
      };
    },
  });

  logger.info('[kg] rule-card sweep', {
    workspaceId,
    missing: targets.length,
    carded: stamped,
  });
  return { missing: targets.length, carded: stamped };
}

/**
 * Derive path anchors for the workspace's live rules
 * and facts that have none, or whose anchors predate the current derivation,
 * up to `limit` a run. Pure CPU, no model call; the manifest writes are the
 * only cost, `batchSize` atoms each (`PATH_ANCHOR_BATCH`), so no one write
 * outlives the transaction timeout. A batch that fails throws; the batches
 * before it stay written. Written like `labelWorkspaceHelpKinds`: re-derived
 * under the CAS from the body that is there, so a concurrent edit never
 * receives the anchors of the text it replaced.
 */
export async function labelWorkspacePathAnchors(
  this: KnowledgeGraphService,
  workspaceId: string,
  opts: { limit?: number; batchSize?: number } = {}
): Promise<{ missing: number; anchored: number; withPaths: number }> {
  const loaded = await this.loadWorkspaceManifest(workspaceId);
  if (!loaded) return { missing: 0, anchored: 0, withPaths: 0 };
  const targets = loaded.manifest.atoms.filter(atomNeedsPathAnchors);
  if (targets.length === 0) return { missing: 0, anchored: 0, withPaths: 0 };
  const ids = targets
    .slice(0, opts.limit ?? PATH_ANCHOR_SWEEP_LIMIT)
    .map((a) => a.id);
  const batchSize = Math.max(1, opts.batchSize ?? PATH_ANCHOR_BATCH);

  let anchored = 0;
  let withPaths = 0;
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = new Set(ids.slice(start, start + batchSize));
    const batchStartedAt = Date.now();
    let batchAnchored = 0;
    let batchWithPaths = 0;
    await this.mutateWorkspaceManifest({
      workspaceId,
      writerType: 'path-anchor-label',
      mutator: (prev) => {
        if (!prev) {
          return {
            next: {
              schemaVersion: KG_SCHEMA_VERSION,
              workspaceId,
              updatedAt: new Date().toISOString(),
              atoms: [],
            },
            atomWrites: [],
            noChange: true,
          };
        }
        batchAnchored = 0;
        batchWithPaths = 0;
        const atoms = prev.atoms.map((atom) => {
          if (!batch.has(atom.id) || !atomNeedsPathAnchors(atom)) return atom;
          const anchors = anchorsFor(atom.body);
          batchAnchored++;
          if (anchors.paths.length > 0) batchWithPaths++;
          return { ...atom, anchors };
        });
        if (batchAnchored === 0)
          return { next: prev, atomWrites: [], noChange: true };
        return {
          next: { ...prev, atoms, updatedAt: new Date().toISOString() },
          atomWrites: [],
        };
      },
    });
    anchored += batchAnchored;
    withPaths += batchWithPaths;
    logger.info('[kg] path-anchor batch', {
      workspaceId,
      anchored: batchAnchored,
      durationMs: Date.now() - batchStartedAt,
    });
  }

  logger.info('[kg] path-anchor sweep', {
    workspaceId,
    missing: targets.length,
    anchored,
    withPaths,
  });
  return { missing: targets.length, anchored, withPaths };
}
