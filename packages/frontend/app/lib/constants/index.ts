/**
 * Mirrors the backend's `MAX_LEARNING_BODY_CHARS` - the one ceiling on a
 * convention/memory body, matching what `record_learning` may capture.
 *
 * A cap below it is worse than useless in a textarea: `maxLength` only limits
 * TYPING, never the value React puts there, so a longer body loaded from the
 * server sits in the box looking editable and then 400s on save. This number
 * had three separate copies across the approve dialog, the rule drawer and the
 * recommendations page, and they disagreed.
 */
export const LEARNING_BODY_MAX_LENGTH = 8000;
