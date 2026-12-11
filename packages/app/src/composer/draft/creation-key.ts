/**
 * The creation key for a draft's request. The daemon keeps one request per key, so retrying the
 * same draft resumes its creation, while an edited draft is a new request with its own key.
 */
export function draftCreationKey(draftId: string, request: object): string {
  return `${draftId}:${hash(canonicalJson(request))}`;
}

/**
 * A creation operation is identified by its authored content, editor target and draft
 * occurrence. The initial message id is deliberately excluded: retries may regenerate that id,
 * but they must still join the same creation operation.
 */
export function creationOperationId(
  ownerKey: string,
  input: {
    draftOccurrenceKey: string | null;
    kind: string;
    launchTargetKey: string;
    request: object;
  },
): string {
  return `${ownerKey}:${hash(canonicalJson(withoutMessageIdentity(input)))}`;
}

export function creationRequestFingerprint(request: object): string {
  return hash(canonicalJson(withoutMessageIdentity(request)));
}

/**
 * Identifies what the user authored for a creation attempt. Setup that can be reconstructed from
 * preferences after a reload is deliberately excluded, so the frozen request survives it; an
 * edited prompt or attachment set is newer input and starts a new operation.
 */
export function creationAuthoredInputKey(input: {
  kind: string;
  prompt: string;
  attachments?: unknown;
  launchTargetKey: string;
  agentConfig?: unknown;
  placement?: unknown;
}): string {
  return creationRequestFingerprint({
    kind: input.kind,
    prompt: input.prompt,
    attachments: input.attachments ?? [],
    launchTargetKey: input.launchTargetKey,
    agentConfig: input.agentConfig,
    placement: input.placement,
  });
}

function withoutMessageIdentity(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMessageIdentity);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "clientMessageId")
      .map(([key, entry]) => [key, withoutMessageIdentity(entry)]),
  );
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
}

// 53-bit cyrb53: distinguishes the edits of one draft without WebCrypto, which needs HTTPS.
function hash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
