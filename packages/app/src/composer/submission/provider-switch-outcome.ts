const PROVIDER_SWITCH_REVIEW_PREFIX = "The provider may have changed";

/** A persisted review message must not restore an obsolete staged provider choice. */
export function isProviderSwitchReviewMessage(message: string | undefined): boolean {
  return message?.startsWith(PROVIDER_SWITCH_REVIEW_PREFIX) ?? false;
}

/** The switch may have changed the target even when a later prompt did not send. */
export class ComposerProviderSwitchOutcomeError extends Error {
  constructor(
    readonly promptOutcome: "known-unsent" | "unknown",
    cause: unknown,
  ) {
    super(
      promptOutcome === "known-unsent"
        ? "The provider may have changed, but this prompt was not sent. Inspect the retained submission before continuing."
        : "The provider may have changed and the prompt outcome is unknown. Inspect the retained submission before continuing.",
      { cause },
    );
    this.name = "ComposerProviderSwitchOutcomeError";
  }
}
