/**
 * The messages inside one source event.
 *
 * A connector folds a conversation (Slack thread, meeting, review thread) into
 * one event and stashes each message under `_raw` (see `coalesce.ts`). Every
 * other event, such as a repo rules file, is its own single message. The
 * distiller reads both shapes through `readCoalescedMessages`, so it maps a
 * candidate's quote back to the message, author and link it came from.
 */
import type {
  RecognizedActor,
  ResolvedActor,
  SourceActor,
  SourceEvent,
} from './types';

/** One contributing message inside a coalesced conversation. */
export interface CoalescedMessage {
  text: string;
  sourceUrl?: string;
  occurredAt: string;
  actor: SourceActor;
  resolvedActor?: ResolvedActor;
  /**
   * Per message: a coalesced review thread has several authors, and
   * `coalesceEvents` returns `{...head}`, so anything read off the synthetic event
   * is the first commenter's. Identity has to be resolved per message, like
   * `resolvedActor`.
   */
  resolvedIdentity?: RecognizedActor;
}

/** `_raw` key under which the per-message breakdown is stashed on the synthetic event. */
export const COALESCED_KEY = '__coalescedMessages';

/**
 * Read the per-message breakdown off a coalesced event. Returns a single-message
 * view when the event was not coalesced, so a caller can always rely on a
 * non-empty array.
 */
export function readCoalescedMessages(event: SourceEvent): CoalescedMessage[] {
  const raw = event._raw?.[COALESCED_KEY];
  if (Array.isArray(raw)) return raw as CoalescedMessage[];
  return [
    {
      text: event.text,
      sourceUrl: event.sourceUrl,
      occurredAt: event.occurredAt,
      actor: event.actor,
      resolvedActor: event.resolvedActor,
      resolvedIdentity: event.resolvedIdentity,
    },
  ];
}
