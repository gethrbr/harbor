/**
 * Recommendation service: the review queue for proposed rules and memories.
 *
 * Its methods live in `./recommendation/`, one module per job (the queue,
 * approval, contradictions, conflict reads and conflict resolution), and are
 * installed on the prototype below, so callers and tests see one class.
 */

import type { PrismaClient } from '@prisma/client';

import { installMethods } from '@/lib/utils/install-methods';

import { BaseService } from './base.service';
import * as approval from './recommendation/approve';
import * as conflictReads from './recommendation/conflict-reads';
import * as conflictResolution from './recommendation/conflict-resolution';
import * as contradictions from './recommendation/contradictions';
import * as queue from './recommendation/queue';

export type { ResolveConflictAction } from './recommendation/helpers';
export { readableProposalArms } from './recommendation/types';
export type {
  ListRoutedConflictsOptions,
  RuleVoice,
  RoutedConflictDTO,
  ResolveConflictResult,
  ResolveRoutedConflictArgs,
  SessionCorrectionDTO,
  ConflictTelemetryClassDTO,
  ConflictTelemetryDTO,
  RecommendationWithRelations,
  RecommendationWithAuthor,
  RecommendationFilters,
  ApproveEdits,
  ApproveResult,
} from './recommendation/types';

export class RecommendationService extends BaseService {
  declare prisma: PrismaClient;

  // In ./recommendation/queue.ts.
  declare list: typeof queue.list;
  declare getById: typeof queue.getById;
  declare createProposal: typeof queue.createProposal;
  declare findContradictingActiveConventions: typeof queue.findContradictingActiveConventions;
  declare findActivePendingProposalByBody: typeof queue.findActivePendingProposalByBody;
  declare findSuppressedByBody: typeof queue.findSuppressedByBody;
  declare setHoldReason: typeof queue.setHoldReason;
  declare dismiss: typeof queue.dismiss;
  declare getPendingCount: typeof queue.getPendingCount;

  // In ./recommendation/approve.ts.
  declare approve: typeof approval.approve;
  declare conflictToSettleOnApprove: typeof approval.conflictToSettleOnApprove;
  declare approveConvention: typeof approval.approveConvention;
  declare autoPromoteLearning: typeof approval.autoPromoteLearning;
  declare applyApprovedConventionTx: typeof approval.applyApprovedConventionTx;
  declare applyApprovedFactTx: typeof approval.applyApprovedFactTx;
  declare factFromSentence: typeof approval.factFromSentence;
  declare approveFact: typeof approval.approveFact;

  // In ./recommendation/contradictions.ts.
  declare recordContradictionConflicts: typeof contradictions.recordContradictionConflicts;
  declare recordAutoContradiction: typeof contradictions.recordAutoContradiction;
  declare foldOlderOpenPairsTx: typeof contradictions.foldOlderOpenPairsTx;
  declare recordBornSupersededTx: typeof contradictions.recordBornSupersededTx;

  // In ./recommendation/conflict-reads.ts.
  declare ruleVoices: typeof conflictReads.ruleVoices;
  declare listRoutedConflicts: typeof conflictReads.listRoutedConflicts;
  declare getConflictTelemetry: typeof conflictReads.getConflictTelemetry;
  declare getConflictById: typeof conflictReads.getConflictById;
  declare draftConflictMerge: typeof conflictReads.draftConflictMerge;
  declare readSessionContextCorrections: typeof conflictReads.readSessionContextCorrections;

  // In ./recommendation/conflict-resolution.ts.
  declare resolveRoutedConflict: typeof conflictResolution.resolveRoutedConflict;
  declare applyRoutedConflictResolution: typeof conflictResolution.applyRoutedConflictResolution;
  declare resolveLandedConflict: typeof conflictResolution.resolveLandedConflict;
  declare resolveLandedConflictTx: typeof conflictResolution.resolveLandedConflictTx;
  declare retireForSupersessionTx: typeof conflictResolution.retireForSupersessionTx;
  declare idempotentOrConflict: typeof conflictResolution.idempotentOrConflict;
  declare resolveConflictTx: typeof conflictResolution.resolveConflictTx;
}

installMethods(
  RecommendationService,
  queue,
  approval,
  contradictions,
  conflictReads,
  conflictResolution
);
