import type { DeliveryEvidence } from "../../timeline/index.js";
import { matchesDeliverySource, projectedMessageIds, type AgentPromptSource } from "../envelope.js";

interface Candidate {
  id: string;
  source: AgentPromptSource | null;
}

/** The ids of the messages a recipient's history shows it already received. */
export function findSubmitted(
  { matches }: DeliveryEvidence,
  candidates: readonly Candidate[],
): Set<string> {
  const pending = new Map(candidates.map(({ id, source }) => [id, source]));
  const submitted = new Set<string>();
  for (const item of matches) {
    for (const id of projectedMessageIds(item)) {
      const source = pending.get(id);
      if (source !== undefined && matchesDeliverySource(item, source)) submitted.add(id);
    }
  }
  return submitted;
}
