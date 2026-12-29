import { afterEach, describe, expect, it } from "vitest";
import type { AttachmentMetadata, AttachmentStore, SaveAttachmentInput } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "./store";
import { FileUploadTooLargeError, RELAY_UPLOAD_MAX_BYTES } from "./upload-limit";
import {
  __setAttachmentReferenceCollectorForTests,
  deleteAttachments,
  encodeAttachmentsForSend,
  garbageCollectAttachments,
  persistAttachmentFromBytes,
  prepareImageAttachmentsForSend,
  uploadImageAttachments,
} from "./service";

function createAttachment(input: Partial<AttachmentMetadata> = {}): AttachmentMetadata {
  return {
    id: input.id ?? "att_1",
    mimeType: input.mimeType ?? "image/png",
    storageType: input.storageType ?? "web-indexeddb",
    storageKey: input.storageKey ?? "att_1",
    fileName: input.fileName,
    byteSize: input.byteSize,
    createdAt: input.createdAt ?? 1700000000000,
  };
}

function createRecordingStore(): AttachmentStore & {
  deletedIds: string[];
  savedSources: SaveAttachmentInput[];
  releasedUrls: string[];
} {
  const savedSources: SaveAttachmentInput[] = [];
  const releasedUrls: string[] = [];
  const deletedIds: string[] = [];

  return {
    storageType: "web-indexeddb",
    savedSources,
    releasedUrls,
    deletedIds,
    async save(input) {
      savedSources.push(input);
      return createAttachment({
        id: input.id,
        mimeType: input.mimeType,
        fileName: input.fileName,
        byteSize: 4,
      });
    },
    async encodeBase64({ attachment }) {
      return `${attachment.id}:base64`;
    },
    async readBytes({ attachment }) {
      return new TextEncoder().encode(`${attachment.id}:bytes`);
    },
    async resolvePreviewUrl({ attachment }) {
      return `blob:${attachment.id}`;
    },
    async releasePreviewUrl({ url }) {
      releasedUrls.push(url);
    },
    async delete({ attachment }) {
      deletedIds.push(attachment.id);
    },
    async garbageCollect() {},
  };
}

describe("attachment service", () => {
  afterEach(() => {
    __setAttachmentStoreForTests(null);
    __setAttachmentReferenceCollectorForTests(null);
  });

  it("persists raw bytes without requiring a base64 wrapper", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const bytes = new Uint8Array([0, 1, 2, 3]);

    const attachment = await persistAttachmentFromBytes({
      id: "att_bytes",
      bytes,
      mimeType: "image/png",
      fileName: "image.png",
    });

    expect(attachment).toEqual({
      id: "att_bytes",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "att_1",
      fileName: "image.png",
      byteSize: 4,
      createdAt: 1700000000000,
    });
    expect(store.savedSources).toEqual([
      {
        id: "att_bytes",
        mimeType: "image/png",
        fileName: "image.png",
        source: { kind: "bytes", bytes },
      },
    ]);
  });

  it("keeps provider send output byte-compatible", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const attachment = createAttachment({ id: "att_send", mimeType: "image/jpeg" });

    await expect(encodeAttachmentsForSend([attachment])).resolves.toEqual([
      { data: "att_send:base64", mimeType: "image/jpeg" },
    ]);
  });

  it("refuses to delete bytes still referenced by queued or recovery lifecycle state", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    __setAttachmentReferenceCollectorForTests(async () => ({
      referencedIds: new Set(["queued-image", "recovery-pasted-text"]),
      assertCurrent: () => undefined,
    }));

    await deleteAttachments([
      createAttachment({ id: "queued-image" }),
      createAttachment({ id: "recovery-pasted-text", mimeType: "text/plain" }),
      createAttachment({ id: "unreferenced" }),
    ]);

    expect(store.deletedIds).toEqual(["unreferenced"]);
  });

  it("does not issue a direct delete when a store-local await invalidates references", async () => {
    let referencesCurrent = true;
    let releaseDelete!: () => void;
    let reportDeleteStarted!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      reportDeleteStarted = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const recording = createRecordingStore();
    const store: AttachmentStore = {
      ...recording,
      async delete({ attachment, assertCurrent }) {
        reportDeleteStarted();
        await deleteGate;
        // This mirrors the platform-store contract: admission happens after
        // its own asynchronous setup, immediately before destructive I/O.
        assertCurrent?.();
        recording.deletedIds.push(attachment.id);
      },
    };
    __setAttachmentStoreForTests(store);
    __setAttachmentReferenceCollectorForTests(async () => ({
      referencedIds: new Set(),
      assertCurrent: () => {
        if (!referencesCurrent) {
          throw new Error("draft hydration generation changed");
        }
      },
    }));

    const deletion = deleteAttachments([createAttachment({ id: "late-reference" })]);
    await deleteStarted;
    referencesCurrent = false;
    releaseDelete();
    await deletion;

    expect(recording.deletedIds).toEqual([]);
  });

  it("does not collect an attachment persisted while garbage collection is starting", async () => {
    let releaseSave: () => void = () => undefined;
    let reportSaveStarted: () => void = () => undefined;
    const saveStarted = new Promise<void>((resolve) => {
      reportSaveStarted = resolve;
    });
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const garbageCollections: string[][] = [];
    const store: AttachmentStore = {
      ...createRecordingStore(),
      async save(input) {
        reportSaveStarted();
        await saveGate;
        return createAttachment({ id: input.id });
      },
      async garbageCollect({ referencedIds }) {
        garbageCollections.push([...referencedIds]);
      },
    };
    __setAttachmentStoreForTests(store);

    const persist = persistAttachmentFromBytes({
      id: "assistant-preview",
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    });
    await saveStarted;
    const collect = garbageCollectAttachments({ referencedIds: new Set() });

    try {
      await Promise.resolve();
      expect(garbageCollections).toEqual([]);
    } finally {
      releaseSave();
      await Promise.all([persist, collect]);
    }

    expect(garbageCollections).toEqual([["assistant-preview"]]);
  });

  it("rechecks reference authority after waiting behind another service GC", async () => {
    let releaseFirstCollection!: () => void;
    let reportFirstCollectionStarted!: () => void;
    const firstCollectionStarted = new Promise<void>((resolve) => {
      reportFirstCollectionStarted = resolve;
    });
    const firstCollectionGate = new Promise<void>((resolve) => {
      releaseFirstCollection = resolve;
    });
    let garbageCollectionCalls = 0;
    const store: AttachmentStore = {
      ...createRecordingStore(),
      async garbageCollect() {
        garbageCollectionCalls += 1;
        if (garbageCollectionCalls === 1) {
          reportFirstCollectionStarted();
          await firstCollectionGate;
        }
      },
    };
    __setAttachmentStoreForTests(store);

    const first = garbageCollectAttachments({ referencedIds: new Set() });
    await firstCollectionStarted;
    let referencesCurrent = true;
    const second = garbageCollectAttachments({
      referencedIds: new Set(),
      assertCurrent: () => {
        if (!referencesCurrent) {
          throw new Error("draft hydration generation changed");
        }
      },
    });
    referencesCurrent = false;
    releaseFirstCollection();

    await first;
    await expect(second).rejects.toThrow("draft hydration generation changed");
    expect(garbageCollectionCalls).toBe(1);
  });

  it("uploads image attachments sequentially via uploadFile without inlining base64", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);

    const events: string[] = [];
    const firstGate = (() => {
      let release: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    })();
    const client = {
      isRelayed: false,
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
        events.push(`start:${input.fileName}`);
        if (input.fileName === "first.jpg") {
          await firstGate.promise;
        }
        events.push(`end:${input.fileName}`);
        return {
          requestId: `req-${input.fileName}`,
          file: {
            type: "uploaded_file" as const,
            id: `upload_${input.fileName}`,
            fileName: input.fileName,
            mimeType: input.mimeType,
            size: input.bytes.byteLength,
            path: `/home/user/.paseo/uploads/upload_${input.fileName}/${input.fileName}`,
          },
          error: null,
        };
      },
    };

    const uploadPromise = uploadImageAttachments({
      client,
      images: [
        createAttachment({ id: "img-1", fileName: "first.jpg", mimeType: "image/jpeg" }),
        createAttachment({ id: "img-2", fileName: "second.png", mimeType: "image/png" }),
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    // Second photo must NOT start uploading until first photo's response has resolved.
    expect(events).toEqual(["start:first.jpg"]);
    firstGate.release();

    const uploaded = await uploadPromise;
    expect(events).toEqual([
      "start:first.jpg",
      "end:first.jpg",
      "start:second.png",
      "end:second.png",
    ]);
    expect(uploaded).toEqual([
      {
        type: "uploaded_file",
        id: "upload_first.jpg",
        fileName: "first.jpg",
        mimeType: "image/jpeg",
        size: new TextEncoder().encode("img-1:bytes").byteLength,
        path: "/home/user/.paseo/uploads/upload_first.jpg/first.jpg",
        role: "image",
      },
      {
        type: "uploaded_file",
        id: "upload_second.png",
        fileName: "second.png",
        mimeType: "image/png",
        size: new TextEncoder().encode("img-2:bytes").byteLength,
        path: "/home/user/.paseo/uploads/upload_second.png/second.png",
        role: "image",
      },
    ]);
  });

  it("uses file.upload.request when daemon advertises uploadedImageAttachments and falls back to inline base64 images on legacy daemons", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const attachment = createAttachment({
      id: "img-compat",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
    });

    const uploadCalls: string[] = [];
    const modernClient = {
      isRelayed: false,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
        uploadCalls.push(input.fileName);
        return {
          requestId: "req-modern",
          file: {
            type: "uploaded_file" as const,
            id: "upload_photo",
            fileName: input.fileName,
            mimeType: input.mimeType,
            size: input.bytes.byteLength,
            path: "/home/user/.paseo/uploads/upload_photo/photo.jpg",
          },
          error: null,
        };
      },
    };

    const modernResult = await prepareImageAttachmentsForSend({
      client: modernClient,
      images: [attachment],
    });
    expect(uploadCalls).toEqual(["photo.jpg"]);
    expect(modernResult).toEqual({
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_photo",
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          size: new TextEncoder().encode("img-compat:bytes").byteLength,
          path: "/home/user/.paseo/uploads/upload_photo/photo.jpg",
          role: "image",
        },
      ],
    });

    const legacyUploadCalls: string[] = [];
    const legacyClient = {
      isRelayed: false,
      getLastServerInfoMessage: () => ({ features: {} }),
      uploadFile: async (input: { fileName: string }) => {
        legacyUploadCalls.push(input.fileName);
        throw new Error("uploadFile must not be called for legacy daemon image sends");
      },
    };

    const legacyResult = await prepareImageAttachmentsForSend({
      client: legacyClient,
      images: [attachment],
    });
    expect(legacyUploadCalls).toEqual([]);
    expect(legacyResult).toEqual({
      images: [{ data: "img-compat:base64", mimeType: "image/jpeg" }],
    });
  });

  it("reuses prepared inline bytes for legacy daemons without re-encoding", async () => {
    const store: AttachmentStore = {
      ...createRecordingStore(),
      async encodeBase64() {
        throw new Error("prepared inline bytes must not be encoded again");
      },
    };
    __setAttachmentStoreForTests(store);
    const attachment = createAttachment({ id: "img-prepared", mimeType: "image/png" });
    const inlineImages = [{ data: "prepared-image-bytes", mimeType: "image/png" }];

    const result = await prepareImageAttachmentsForSend({
      client: {
        isRelayed: false,
        getLastServerInfoMessage: () => ({ features: {} }),
        uploadFile: async () => {
          throw new Error("legacy daemon must not receive file uploads");
        },
      },
      images: [attachment],
      inlineImages,
    });

    expect(result).toEqual({ images: inlineImages });
  });

  it("blocks unreadable images instead of submitting only the readable subset", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests({
      ...store,
      async encodeBase64({ attachment }) {
        if (attachment.id === "missing") throw new Error("file missing");
        return "readable";
      },
      async readBytes({ attachment }) {
        if (attachment.id === "missing") throw new Error("file missing");
        return new Uint8Array([1]);
      },
    });
    const images = [
      createAttachment({ id: "readable" }),
      createAttachment({ id: "missing", fileName: "missing.png" }),
    ];
    await expect(encodeAttachmentsForSend(images)).rejects.toThrow("missing.png");
    await expect(
      uploadImageAttachments({
        client: {
          isRelayed: false,
          uploadFile: async () => ({
            requestId: "upload",
            error: null,
            file: {
              type: "uploaded_file" as const,
              id: "uploaded",
              fileName: "readable.png",
              mimeType: "image/png",
              size: 1,
              path: "/uploads/readable.png",
            },
          }),
        },
        images,
      }),
    ).rejects.toThrow("missing.png");
  });
  it("refuses an image over the relay limit on a relayed client only", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests({
      ...store,
      readBytes: async () => new Uint8Array(RELAY_UPLOAD_MAX_BYTES + 1),
    });
    const images = [createAttachment({ id: "huge", fileName: "huge.png" })];
    const uploaded: string[] = [];
    const client = (isRelayed: boolean) => ({
      isRelayed,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
      uploadFile: async (input: { fileName: string }) => {
        uploaded.push(input.fileName);
        return { requestId: "req", file: null, error: "stop after sending" };
      },
    });

    await expect(prepareImageAttachmentsForSend({ client: client(true), images })).rejects.toThrow(
      FileUploadTooLargeError,
    );
    expect(uploaded).toEqual([]);

    await expect(prepareImageAttachmentsForSend({ client: client(false), images })).rejects.toThrow(
      "stop after sending",
    );
    expect(uploaded).toEqual(["huge.png"]);
  });

  it("refuses an uploaded send when any source image is missing", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests({
      ...store,
      async readBytes(input) {
        if (input.attachment.id === "img-gone") throw new Error("ENOENT");
        return await store.readBytes(input);
      },
    });
    const uploaded: string[] = [];
    const client = {
      isRelayed: false,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
        uploaded.push(input.fileName);
        return {
          requestId: "req",
          error: null,
          file: {
            type: "uploaded_file" as const,
            id: input.fileName,
            fileName: input.fileName,
            mimeType: input.mimeType,
            size: input.bytes.length,
            path: `/uploads/${input.fileName}`,
          },
        };
      },
    };
    await expect(
      prepareImageAttachmentsForSend({
        client,
        images: [
          createAttachment({ id: "img-1", fileName: "one.png" }),
          createAttachment({ id: "img-gone", fileName: "gone.png" }),
        ],
      }),
    ).rejects.toThrow("gone.png");
    // Uploads that preceded the unreadable image may already exist; no prompt is submitted here.
    expect(uploaded).toEqual(["one.png"]);
  });
});
