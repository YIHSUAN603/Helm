// Workspace list state, persisted to localStorage (names, folders,
// and startup recipes survive a restart).
// Cross-store orchestration (e.g. moving sessions on delete) lives in
// src/commands/actions.ts to keep stores free of circular imports.
import { create } from "zustand";
import {
  nextWorkspaceName,
  normalizeRecipe,
  normalizeWorkspaces,
  serializeWorkspaces,
  type Workspace,
  type WorkspaceRecipe,
} from "./workspaceGroups";
import { moveWorkspaceRelative } from "./sidebarOrder";

interface WorkspaceState {
  workspaces: Workspace[];
  /** Create "Workspace N" and return its id. */
  createWorkspace: () => string;
  renameWorkspace: (id: string, name: string) => void;
  /** Set (or clear) the default working directory for new sessions in this workspace. */
  setWorkspaceFolder: (id: string, folder: string | undefined) => void;
  /** Set (or clear) the startup env/command for new sessions in this workspace.
   *  Normalized on the way in, so a reserved or malformed env key never lands
   *  in the store at all — the UI reports it, the store simply never holds it. */
  setWorkspaceRecipe: (id: string, recipe: WorkspaceRecipe | undefined) => void;
  /** 把 Space `dragId` 移到 `targetId` 之前或之後。 */
  reorderWorkspace: (dragId: string, targetId: string, edge: "before" | "after") => void;
  /** 移除 workspace 本身；最後一個不可刪。 */
  deleteWorkspace: (id: string) => void;
}

const STORAGE_KEY = "helm.workspaces";

/** Windows env blocks are case-insensitive, which changes what counts as a
 *  reserved key. Read once here rather than in the pure helpers, which stay
 *  platform-agnostic and take it as an argument (same shape as launchFolder.ts). */
const IS_WINDOWS =
  typeof navigator !== "undefined" && navigator.platform.startsWith("Win");

function loadWorkspaces(): Workspace[] {
  try {
    return normalizeWorkspaces(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]"), IS_WINDOWS);
  } catch {
    return normalizeWorkspaces(null, IS_WINDOWS);
  }
}

/** Write through and return the list, so each setter stays a single expression.
 *  A throwing setItem (quota, private browsing) must not abort the state
 *  change itself — losing persistence is better than losing the workspace. */
function persist(list: Workspace[]): Workspace[] {
  try {
    localStorage.setItem(STORAGE_KEY, serializeWorkspaces(list));
  } catch {
    /* ignore */
  }
  return list;
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  workspaces: loadWorkspaces(),

  createWorkspace: () => {
    const id = crypto.randomUUID();
    set((s) => ({
      workspaces: persist([
        ...s.workspaces,
        { id, name: nextWorkspaceName(s.workspaces) },
      ]),
    }));
    return id;
  },

  renameWorkspace: (id, name) =>
    set((s) => ({
      workspaces: persist(s.workspaces.map((w) => (w.id === id ? { ...w, name } : w))),
    })),

  setWorkspaceFolder: (id, folder) =>
    set((s) => ({
      workspaces: persist(s.workspaces.map((w) => (w.id === id ? { ...w, folder } : w))),
    })),

  setWorkspaceRecipe: (id, recipe) =>
    set((s) => ({
      workspaces: persist(
        s.workspaces.map((w) =>
          w.id === id ? { ...w, recipe: normalizeRecipe(recipe, IS_WINDOWS) } : w,
        ),
      ),
    })),

  reorderWorkspace: (dragId, targetId, edge) =>
    set((s) => {
      const next = moveWorkspaceRelative(s.workspaces, dragId, targetId, edge);
      // 沒有移動就不寫入 localStorage；回傳原 state 讓訂閱者不重繪。
      return next === s.workspaces ? s : { workspaces: persist(next) };
    }),

  deleteWorkspace: (id) =>
    set((s) => {
      if (s.workspaces.length <= 1) return s;
      const next = s.workspaces.filter((w) => w.id !== id);
      return next.length === s.workspaces.length ? s : { workspaces: persist(next) };
    }),
}));
