import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import {
  collectPinnedUploadAttachmentIds,
  collectRetainedAttachmentIds,
  retainAttachmentForGarbageCollection,
} from "@/attachments/gc-retention";
import { getAttachmentStore } from "@/attachments/store";
import type {
  AttachmentStore,
  AttachmentMetadata,
  FindAttachmentInput,
  GarbageCollectInput,
  SaveAttachmentInput,
} from "@/attachments/types";
import { defaultWorkspaceFileCache } from "@/attachments/workspace-file-cache";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import { i18n } from "@/i18n/i18next";

const activePersistence = new Set<Promise<AttachmentMetadata>>();
const persistedDuringGarbageCollection = new Set<string>();
let pendingGarbageCollections = 0;
let garbageCollectionTail: Promise<void> = Promise.resolve();
let persistenceBarrier: Promise<void> | null = null;
let releasePersistenceBarrier: (() => void) | null = null;
export interface AttachmentReferenceSnapshot {
  referencedIds: ReadonlySet<string>;
  /** Proves this exact lifecycle reference view still belongs to a safe generation. */
  assertCurrent: () => void;
}

let collectLifecycleReferencedAttachmentIds: (() => Promise<AttachmentReferenceSnapshot>) | null =
  null;

/**
 * Draft/session ownership lives above the attachment store. Registering this
 * collector lets the legacy direct-delete helper fail closed when an image or
 * pasted-text blob is still reachable from a queue or recovery record.
 */
export function registerAttachmentReferenceCollector(
  collector: (() => Promise<AttachmentReferenceSnapshot>) | null,
): void {
  collectLifecycleReferencedAttachmentIds = collector;
}

async function waitForPersistenceBarrier(): Promise<void> {
  const barrier = persistenceBarrier;
  if (!barrier) {
    return;
  }
  await barrier;
  await waitForPersistenceBarrier();
}

async function persistAttachment(input: SaveAttachmentInput): Promise<AttachmentMetadata> {
  await waitForPersistenceBarrier();
  const pending = (async () => {
    const store = await getAttachmentStore();
    const attachment = await store.save(input);
    if (pendingGarbageCollections > 0) {
      persistedDuringGarbageCollection.add(attachment.id);
    }
    return attachment;
  })();
  activePersistence.add(pending);
  try {
    return await pending;
  } finally {
    activePersistence.delete(pending);
  }
}

export async function persistAttachmentFromBlob(input: {
  blob: Blob;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "blob", blob: input.blob },
  });
}

export async function persistAttachmentFromDataUrl(input: {
  dataUrl: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "data_url", dataUrl: input.dataUrl },
  });
}

export async function persistAttachmentFromBytes(input: {
  bytes: Uint8Array;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "bytes", bytes: input.bytes },
  });
}

/**
 * Read UTF-8 attachment bytes without normalizing the text. In particular,
 * `ignoreBOM` preserves an intentional leading U+FEFF from a clipboard paste.
 */
export async function readAttachmentTextExact(attachment: AttachmentMetadata): Promise<string> {
  const store = await getAttachmentStore();
  const base64 = await store.encodeBase64({ attachment });
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

export async function persistAttachmentFromFileUri(input: {
  uri: string;
  mimeType?: string;
  fileName?: string | null;
  id?: string;
}): Promise<AttachmentMetadata> {
  return await persistAttachment({
    id: input.id,
    mimeType: input.mimeType,
    fileName: input.fileName,
    source: { kind: "file_uri", uri: input.uri },
  });
}

export async function withRetainedAttachments<T>(
  attachments: readonly AttachmentMetadata[] | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!attachments || attachments.length === 0) {
    return await run();
  }
  const releases = attachments.map((attachment) =>
    retainAttachmentForGarbageCollection(attachment.id),
  );
  try {
    return await run();
  } finally {
    for (const release of releases) {
      release();
    }
  }
}

export async function encodeAttachmentsForSend(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<Array<{ data: string; mimeType: string }> | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  return await withRetainedAttachments(attachments, async () => {
    const store = await getAttachmentStore();
    const encoded = await Promise.all(
      attachments.map(async (attachment) => {
        try {
          const data = await store.encodeBase64({ attachment });
          return {
            data,
            mimeType: attachment.mimeType,
          };
        } catch (error) {
          throw new Error(
            `Unable to read image attachment: ${attachment.fileName || attachment.id}`,
            {
              cause: error,
            },
          );
        }
      }),
    );

    return encoded;
  });
}

const DEFAULT_UPLOAD_EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

function resolveUploadedImageFileName(attachment: AttachmentMetadata): string {
  const existing = attachment.fileName?.trim();
  if (existing) {
    return existing;
  }
  const ext = DEFAULT_UPLOAD_EXTENSION_BY_MIME[attachment.mimeType.toLowerCase()] ?? ".img";
  return `${attachment.id}${ext}`;
}

export interface ImageUploadClient {
  uploadFile: (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => Promise<{
    requestId: string;
    file: UploadedFileAttachment | null;
    error: string | null;
  }>;
}

export interface ImageSendClient extends ImageUploadClient {
  getLastServerInfoMessage: () => { features?: { uploadedImageAttachments?: boolean } } | null;
}

export interface PreparedImagePayload {
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: UploadedFileAttachment[];
}

export async function findExistingAttachment(
  input: FindAttachmentInput,
): Promise<AttachmentMetadata | null> {
  const store = await getAttachmentStore();
  if (!store.find) {
    return null;
  }
  return await store.find(input);
}

export async function readAttachmentBytes(attachment: AttachmentMetadata): Promise<Uint8Array> {
  const store = await getAttachmentStore();
  return await store.readBytes({ attachment });
}

/**
 * Uploads persisted image attachments sequentially via `file.upload.request` so multi-photo
 * batches drain cleanly between files instead of queueing concurrently on mobile sockets.
 * Each uploaded image is marked with `role: "image"` inside `uploaded_file` so capable daemons
 * resolve it into a native vision block + timeline thumbnail.
 */
export async function uploadImageAttachments(input: {
  client: ImageUploadClient;
  images: readonly AttachmentMetadata[] | undefined;
}): Promise<UploadedFileAttachment[] | undefined> {
  if (!input.images || input.images.length === 0) {
    return undefined;
  }

  return await withRetainedAttachments(input.images, async () => {
    const uploaded: UploadedFileAttachment[] = [];
    for (const attachment of input.images ?? []) {
      const fileName = resolveUploadedImageFileName(attachment);
      let bytes: Uint8Array;
      try {
        bytes = await readAttachmentBytes(attachment);
      } catch (error) {
        throw new Error(
          `Unable to read image attachment: ${attachment.fileName || attachment.id}`,
          {
            cause: error,
          },
        );
      }
      if (bytes.byteLength > FILE_UPLOAD_MAX_BYTES) {
        throw new Error(i18n.t("composer.errors.fileTooLarge", { size: "50MB", fileName }));
      }
      const response = await input.client.uploadFile({
        fileName,
        mimeType: attachment.mimeType,
        bytes,
      });
      if (response.error || !response.file) {
        throw new Error(response.error ?? "Upload failed.");
      }
      uploaded.push({
        ...response.file,
        role: "image",
      });
    }

    return uploaded.length > 0 ? uploaded : undefined;
  });
}

/**
 * Prepares image attachments for agent prompt/create RPCs.
 *
 * Hosts advertising `server_info.features.uploadedImageAttachments` receive sequential
 * `file.upload.request` uploads tagged with `role: "image"`. Older hosts strip `role: "image"`
 * and degrade the upload to plain file-path text, so they keep receiving inline base64 `images`.
 */
export async function prepareImageAttachmentsForSend(input: {
  client: ImageSendClient;
  images: readonly AttachmentMetadata[] | undefined;
  /**
   * Bytes already prepared for presentation. Reused for the older-host inline
   * fallback so a submission never encodes the same image twice.
   */
  inlineImages?: Array<{ data: string; mimeType: string }>;
}): Promise<PreparedImagePayload> {
  if (!input.images || input.images.length === 0) {
    return {};
  }

  // COMPAT(uploadedImageAttachments): added in v0.18.2, remove gate after 2027-06-01.
  if (input.client.getLastServerInfoMessage()?.features?.uploadedImageAttachments === true) {
    const attachments = await uploadImageAttachments({
      client: input.client,
      images: input.images,
    });
    return attachments ? { attachments } : {};
  }

  if (input.inlineImages && input.inlineImages.length > 0) {
    if (input.inlineImages.length !== input.images.length) {
      throw new Error("Prepared image attachments are incomplete");
    }
    return { images: input.inlineImages };
  }
  const images = await encodeAttachmentsForSend(input.images);
  return images ? { images } : {};
}

export async function resolveAttachmentPreviewUrl(attachment: AttachmentMetadata): Promise<string> {
  const store = await getAttachmentStore();
  return await store.resolvePreviewUrl({ attachment });
}

export async function releaseAttachmentPreviewUrl(input: {
  attachment: AttachmentMetadata;
  url: string;
}): Promise<void> {
  const store = await getAttachmentStore();
  if (!store.releasePreviewUrl) {
    return;
  }
  await store.releasePreviewUrl({ attachment: input.attachment, url: input.url });
}

export async function deleteAttachments(
  attachments: readonly AttachmentMetadata[] | undefined,
): Promise<void> {
  if (!attachments || attachments.length === 0) {
    return;
  }
  const collector = collectLifecycleReferencedAttachmentIds;
  if (!collector) {
    // Deleting without a lifecycle reference snapshot can erase a queued or
    // recovery-owned blob. Leave it for the normal GC path instead.
    console.warn("[attachments] Refusing direct delete before lifecycle references are available");
    return;
  }
  let references: AttachmentReferenceSnapshot;
  try {
    references = await collector();
    // The collector checks after its recovery-store read. Reassert at this
    // boundary before deciding whether any blob is deletable.
    references.assertCurrent();
  } catch (error) {
    // A failed recovery-store read is deliberately fail-closed; otherwise a
    // temporary storage failure could turn an uncertain send into data loss.
    console.warn(
      "[attachments] Refusing direct delete because lifecycle references are unavailable",
      error,
    );
    return;
  }
  const retainedIds = collectRetainedAttachmentIds();
  const deletable = attachments.filter(
    (attachment) => !references.referencedIds.has(attachment.id) && !retainedIds.has(attachment.id),
  );
  if (deletable.length === 0) return;
  let store: AttachmentStore;
  try {
    store = await getAttachmentStore();
    // Loading a platform store can yield. Do not let an old reference snapshot
    // cross that await into a destructive store request.
    references.assertCurrent();
  } catch (error) {
    console.warn(
      "[attachments] Refusing direct delete because lifecycle references changed",
      error,
    );
    return;
  }
  await Promise.all(
    deletable.map(async (attachment) => {
      try {
        // Stores repeat this synchronous assertion after their own internal
        // awaits, immediately before the physical delete request.
        references.assertCurrent();
        await store.delete({ attachment, assertCurrent: references.assertCurrent });
      } catch (error) {
        console.warn("[attachments] Failed to delete attachment", {
          id: attachment.id,
          error,
        });
      }
    }),
  );
}

/** Test seam for the fail-closed direct-delete guard. */
export function __setAttachmentReferenceCollectorForTests(
  collector: (() => Promise<AttachmentReferenceSnapshot>) | null,
): void {
  collectLifecycleReferencedAttachmentIds = collector;
}

export async function garbageCollectAttachments(input: GarbageCollectInput): Promise<void> {
  pendingGarbageCollections += 1;
  if (!persistenceBarrier) {
    persistenceBarrier = new Promise<void>((resolve) => {
      releasePersistenceBarrier = resolve;
    });
  }

  const previousGarbageCollection = garbageCollectionTail;
  const currentGarbageCollection = (async () => {
    await previousGarbageCollection;
    while (activePersistence.size > 0) {
      await Promise.allSettled(activePersistence);
    }
    input.assertCurrent?.();
    const referencedIds = new Set(input.referencedIds);
    for (const id of collectRetainedAttachmentIds()) {
      referencedIds.add(id);
    }
    for (const id of persistedDuringGarbageCollection) {
      referencedIds.add(id);
    }
    for (const id of await collectPinnedUploadAttachmentIds()) {
      referencedIds.add(id);
    }
    for (const id of await defaultWorkspaceFileCache.collectCachedAttachmentIds()) {
      referencedIds.add(id);
    }
    const store = await getAttachmentStore();
    // The service cannot know what asynchronous setup a platform store needs.
    // Pass the authority through so it is checked at the actual delete site.
    input.assertCurrent?.();
    await store.garbageCollect({ referencedIds, assertCurrent: input.assertCurrent });
  })();
  garbageCollectionTail = currentGarbageCollection.catch(() => undefined);

  try {
    await currentGarbageCollection;
  } finally {
    pendingGarbageCollections -= 1;
    if (pendingGarbageCollections === 0) {
      persistedDuringGarbageCollection.clear();
      const release = releasePersistenceBarrier;
      releasePersistenceBarrier = null;
      persistenceBarrier = null;
      release?.();
    }
  }
}
