import { LearningKind } from '@prisma/client';
import { z } from 'zod';

import { KG_AUTO_MODES } from '@/lib/kg/qualify-learning';

import { entityId } from './common.validation';

export const workspaceParamsSchema = z.object({
  workspaceId: entityId(),
});

export const updateAgentSettingsSchema = z.object({
  // Knowledge-graph auto-insert review gate, not a chat-write setting.
  reviewPolicy: z.enum(['all', 'high_risk', 'none']).optional(),
  kgAutoMode: z.enum(KG_AUTO_MODES).optional(),
  learnFromCorrections: z.boolean().optional(),

  // `null` is "Never" and is the only way to turn the policy back off, so this
  // is the one nullable field in this schema: `undefined` means "the client did
  // not send it" and leaves the setting alone, while `null` is a decision.
  //
  // The three literals are the whole vocabulary. A window this schema accepts
  // is a window that archives rules, so it accepts exactly the three the
  // setting offers.
  //
  // `unusedRuleRetireSetById` / `SetAt` are deliberately not here. They are
  // receipt evidence, stamped by the service from the authenticated caller; a
  // client that could send them could name a different author.
  unusedRuleRetireDays: z
    .union([z.literal(60), z.literal(90), z.literal(180)])
    .nullable()
    .optional(),

  // Kinds the sweep never touches, whatever the window says.
  //
  // Not nullable, unlike the window above. "Exempt nothing" is the empty
  // array; `null` would be a second spelling of the same state, and the column
  // is `not null default array[]` so there is only one.
  //
  // The enum is the Prisma one, so a kind added to the schema is rejected
  // here until somebody decides whether it may be exempted. That is the
  // intended friction: this list decides what the sweep may never archive.
  unusedRuleRetireExemptKinds: z
    .array(z.nativeEnum(LearningKind))
    .max(Object.keys(LearningKind).length)
    .optional(),
});

/**
 * `GET …/agent-settings/unused-retire-preview?days=90` - the dry run behind
 * the setting preview. `days` is required and unsaved: the whole point is to
 * answer "what would happen if I chose this" before anything is written.
 */
export const unusedRetirePreviewQuerySchema = z.object({
  days: z.coerce
    .number()
    .int()
    .pipe(z.union([z.literal(60), z.literal(90), z.literal(180)])),

  /**
   * The exempt kinds to judge against, comma separated, and unsaved for the
   * same reason `days` is: the checkboxes and the Select are one form, and a
   * preview that reads the stored list while reading the unsaved window prices
   * a policy that exists in neither place.
   *
   * Absent and empty are different answers and the transform keeps them
   * apart. `undefined` means "the caller is not overriding, use the stored
   * list"; `?exempt=` means "this person has ticked nothing", which is a real
   * choice and the one that retires the most. A `?? []` anywhere on this path
   * collapses the two and silently un-protects every kind.
   */
  exempt: z
    .string()
    .optional()
    .transform((raw) =>
      raw === undefined
        ? undefined
        : raw
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
    )
    .pipe(z.array(z.nativeEnum(LearningKind)).optional()),
});
