import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { ProjectGroupingMemberResult } from "@getpaseo/client/project-grouping";
import type { AppProjectGroupingMember } from "@/projects/project-grouping";

const STORAGE_KEY = "project-grouping-retry";

export interface PendingProjectGroupingOperation {
  operationId: string;
  action: "link" | "unlink";
  logicalGroupId: string;
  members: AppProjectGroupingMember[];
  results: ProjectGroupingMemberResult[];
  updatedAt: number;
}

interface ProjectGroupingStoreState {
  pendingByOperationId: Record<string, PendingProjectGroupingOperation>;
  remember: (operation: PendingProjectGroupingOperation) => void;
  forget: (operationId: string) => void;
}

export const useProjectGroupingStore = create<ProjectGroupingStoreState>()(
  persist(
    (set) => ({
      pendingByOperationId: {},
      remember: (operation) =>
        set((state) => ({
          pendingByOperationId: {
            ...state.pendingByOperationId,
            [operation.operationId]: operation,
          },
        })),
      forget: (operationId) =>
        set((state) => {
          if (!state.pendingByOperationId[operationId]) return state;
          const pendingByOperationId = { ...state.pendingByOperationId };
          delete pendingByOperationId[operationId];
          return { pendingByOperationId };
        }),
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({ pendingByOperationId: state.pendingByOperationId }),
    },
  ),
);

/** The newest incomplete operation touching an exact host project, if any. */
export function latestPendingProjectGrouping(
  state: Pick<ProjectGroupingStoreState, "pendingByOperationId">,
  input: { serverId: string; projectId: string },
): PendingProjectGroupingOperation | null {
  let latest: PendingProjectGroupingOperation | null = null;
  for (const operation of Object.values(state.pendingByOperationId)) {
    const touches = operation.members.some(
      (member) => member.serverId === input.serverId && member.projectId === input.projectId,
    );
    if (!touches) continue;
    if (!latest || operation.updatedAt > latest.updatedAt) latest = operation;
  }
  return latest;
}
