import { useActionHandler } from "@/actions";
import { WorkspaceUndoRecoverySurface } from "./workspace-undo-recovery-surface";
import { hasUndoableWorkspaceArchive, undoLatestWorkspaceArchive } from "./undo-window";

/**
 * Cmd/Ctrl+Z for the archive toast and the persistent failed-Undo recovery surface.
 * Mounted once at the app root because the row that started the archive unmounts as soon as
 * its workspace hides. It claims the key only while an archive can be undone or a failed
 * owner can be retried.
 */
export function WorkspaceArchiveUndoShortcutHost() {
  useActionHandler(
    "paseo/workspace.archive.undo",
    () => (undoLatestWorkspaceArchive() ? undefined : { handled: false }),
    { enabled: hasUndoableWorkspaceArchive },
  );
  return <WorkspaceUndoRecoverySurface />;
}
