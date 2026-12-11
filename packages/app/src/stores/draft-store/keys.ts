/**
 * 0.19 and earlier wrote this key as one whole envelope. It remains untouched as the source for a
 * one-time candidate bootstrap and remains readable by a legacy rollback. Candidate writes never
 * target it again, so a stale legacy window cannot replace a new occurrence.
 *
 * A legitimate legacy-only edit made after bootstrap stays in this key; importing it requires an
 * explicit future migration and is never merged implicitly from a stale envelope.
 */
export const LEGACY_DRAFT_PERSISTENCE_KEY = "paseo-drafts";
/**
 * Candidate-owned key. The envelope carries the schema version, so future migrations keep this
 * same stable name and never bootstrap again from the legacy key.
 */
export const CANDIDATE_DRAFT_PERSISTENCE_KEY = "paseo-drafts-owned";
