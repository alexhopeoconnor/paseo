import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { MeasuredWidthReader } from "@/hooks/use-measured-width";
import { getAgentAttachmentPillContent } from "@/attachments/attachment-pill-content";
import { getSentWorkspaceFileSubtitle } from "@/attachments/workspace-file";
import { useDaemonUploadedImages } from "@/attachments/use-daemon-uploaded-image";
import { CompactAttachments, type AttachmentEntry } from "@/components/compact-attachments";
import { contentEntry, fileKind, imageEntry } from "@/components/compact-attachments/entries";
import type { DaemonUploadedImageAttachment, UserMessageImageAttachment } from "@/types/stream";
import {
  PastedTextSheet,
  type ReadOnlyPastedTextInspectorTarget,
} from "@/composer/pasted-text-sheet";

function isDaemonUpload(image: UserMessageImageAttachment): image is DaemonUploadedImageAttachment {
  return image.storageType === "daemon-upload";
}

/** A sent message's images and attachments: see `CompactAttachments`. */
export function CompactMessageAttachments({
  images,
  attachments,
  client,
  serverId,
  room,
}: {
  images: readonly UserMessageImageAttachment[];
  attachments: readonly AgentAttachment[];
  client?: DaemonClient | null;
  serverId?: string;
  /** The room the line has inside the message's bubble. */
  room: MeasuredWidthReader;
}) {
  const { t } = useTranslation();
  const [textTarget, setTextTarget] = useState<ReadOnlyPastedTextInspectorTarget | null>(null);
  const openText = useCallback(
    (text: string, title: string) => setTextTarget({ kind: "read_only", text, title }),
    [],
  );
  const closeText = useCallback(() => setTextTarget(null), []);
  const uploads = useMemo(() => images.filter(isDaemonUpload), [images]);
  const downloaded = useDaemonUploadedImages({ images: uploads, client, serverId });
  const entries = useMemo(() => {
    const downloadedById = new Map(uploads.map((upload, i) => [upload.id, downloaded[i]]));
    const openLabel = t("composer.attachments.openImage");
    const untitled = t("composer.attachments.untitledImage");
    const imageEntries = images.map((image): AttachmentEntry => {
      const metadata = isDaemonUpload(image) ? (downloadedById.get(image.id) ?? null) : image;
      return imageEntry({
        key: `image:${image.id}`,
        metadata,
        fileName: image.fileName,
        mimeType: image.mimeType,
        untitled,
        open: metadata ? { type: "image", metadata } : null,
        openLabel,
        onRemove: null,
        removeLabel: "",
      });
    });
    const attachmentEntries = attachments.map((attachment, index) =>
      sentAttachmentEntry(attachment, index, t, openText),
    );
    return [...imageEntries, ...attachmentEntries];
  }, [attachments, downloaded, images, openText, t, uploads]);
  return (
    <>
      <CompactAttachments entries={entries} room={room} />
      <PastedTextSheet
        target={textTarget}
        onClose={closeText}
        testID="sent-message-pasted-text-sheet"
        previewTestID="sent-message-pasted-text-preview"
      />
    </>
  );
}

function sentAttachmentEntry(
  attachment: AgentAttachment,
  index: number,
  t: TFunction,
  openText: (text: string, title: string) => void,
): AttachmentEntry {
  const pill = getAgentAttachmentPillContent(attachment, t);
  const key = `${attachment.type}:${"number" in attachment ? attachment.number : index}`;
  const closed = { open: null, openLabel: pill.title, onRemove: null, removeLabel: "" };
  if (attachment.type === "text") {
    const preview =
      attachment.contextKind === "chat_history"
        ? pill.subtitle
        : (attachment.text
            .split("\n")
            .find((line) => line.trim().length > 0)
            ?.trim()
            .slice(0, 160) ?? "");
    const path = getSentWorkspaceFileSubtitle(attachment);
    const kind = path ? fileKind(pill.title) : undefined;
    let type: string | undefined;
    if (path) {
      type = kind?.type === "file" ? kind.fileType : "";
    } else {
      type = attachment.externalResource?.identifier.trim();
    }
    return contentEntry({
      key,
      content: { ...pill, subtitle: path ?? (preview || pill.subtitle) },
      ...(kind ? { kind } : {}),
      ...(type !== undefined ? { type } : {}),
      ...closed,
      open: { type: "call", run: () => openText(attachment.text, pill.title) },
      openLabel: `Text attachment: ${pill.title}, ${Array.from(attachment.text).length.toLocaleString()} characters. Opens a read-only preview.`,
      testID: "user-message-text-attachment",
    });
  }
  // A workspace file reads as it did in the draft: its type, with its path for the list.
  const kind =
    attachment.type === "uploaded_file"
      ? fileKind(pill.title, pill.subtitle)
      : { type: "other" as const, name: pill.title };
  return contentEntry({ key, content: pill, kind, ...closed });
}
