import { useSyncExternalStore } from "react";

import { invalidateStorageQuotaCache, requestJson, type ProjectRow } from "../api/client";
import type { RunSummary } from "../api/training";
import type { WorkspaceInviteRow, WorkspaceMemberRow } from "../api/workspaces";
import { navigateWithinApp } from "../navigation";
import { clearAuthenticatedResourceCache } from "../utils/authenticatedResourceCache";
import { readStoredString, writeStoredString } from "../utils/storage";

export type WorkspaceRole = "editor" | "owner";
export interface WorkspaceRow {
  id: number;
  kind: "personal" | "team";
  name: string;
  role: WorkspaceRole;
}
// Older responses can still contain the former role names.
export const WORKSPACE_ROLE_LABELS = {
  owner: "소유자", editor: "팀원", admin: "팀원", viewer: "팀원",
} as const;

// Only seed the first paint on a return visit. Each page still refreshes from the server.
interface WorkspaceViewCache {
  trainingActive?: boolean;
  projects?: ProjectRow[];
  runs?: { items: RunSummary[]; running: number; ended: number };
  recentRuns?: RunSummary[];
  teamViews?: Record<number, TeamViewCache>;
}

export interface TeamViewCache {
  role: WorkspaceRole;
  members?: WorkspaceMemberRow[];
  invites?: Omit<WorkspaceInviteRow, "accept_url">[];
}

interface WorkspaceSnapshot {
  viewCache: WorkspaceViewCache;
  userId: number | null;
  items: WorkspaceRow[];
  active: WorkspaceRow | null;
  status: "idle" | "loading" | "ready" | "error";
  notFound: boolean;
  message: string | null;
  error: string | null;
}
const EMPTY: WorkspaceSnapshot = {
  viewCache: {},
  userId: null, items: [], active: null, status: "idle", notFound: false,
  message: null, error: null,
};
let snapshot = EMPTY;
let generation = 0;
const listeners = new Set<() => void>();

function publish(next: WorkspaceSnapshot) {
  const changed = snapshot.active?.id !== next.active?.id || snapshot.userId !== next.userId;
  const membershipsChanged = snapshot.items !== next.items;
  const views = next.viewCache.teamViews;
  if (views && membershipsChanged) {
    for (const id of Object.keys(views).map(Number)) {
      if (!next.items.some(item => item.id === id && item.role === views[id].role)) delete views[id];
    }
  }
  snapshot = changed || snapshot.active?.role !== next.active?.role || next.notFound
    ? { ...next, viewCache: {} } : next;
  if (changed) clearAuthenticatedResourceCache();
  if (changed || membershipsChanged) invalidateStorageQuotaCache();
  listeners.forEach((listener) => listener());
}

export function getWorkspaceSnapshot(): WorkspaceSnapshot { return snapshot; }
export function getActiveWorkspaceId(): number | null { return snapshot.active?.id ?? null; }
export function getWorkspaceKind(id: number | null): WorkspaceRow["kind"] | null {
  return snapshot.items.find((item) => item.id === id)?.kind ?? null;
}
export function subscribeWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useWorkspace(): WorkspaceSnapshot {
  return useSyncExternalStore(subscribeWorkspace, getWorkspaceSnapshot, getWorkspaceSnapshot);
}
export function resetWorkspaces(): void {
  generation++;
  publish(EMPTY);
}
export function dismissWorkspaceMessage(): void { publish({ ...snapshot, message: null }); }

function persist(active: WorkspaceRow, userId: number) {
  writeStoredString(`workspace:${userId}`, String(active.id));
}

function workspaceSwitchMessage(name: string): string {
  return `${name} 워크스페이스로 전환됨`;
}

function workspaceId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id <= 2_147_483_647 ? id : null;
}

/** Revalidate deep links against the server before mounting a scoped page. */
export async function initializeWorkspaces(userId: number, requestedId?: string | null, preferredId?: number): Promise<void> {
  const version = ++generation;
  const sameUser = snapshot.userId === userId;
  publish({ ...(sameUser ? snapshot : EMPTY), userId, status: "loading", notFound: false, error: null });
  try {
    const { items } = await requestJson<{ items: WorkspaceRow[] }>("/api/workspaces");
    if (version !== generation) return;
    const requested = requestedId === undefined || requestedId === null ? undefined : workspaceId(requestedId);
    const selected = requested === undefined ? undefined : items.find((item) => item.id === requested);
    if (requested !== undefined && !selected) {
      // Do not persist or switch to a scope named by an unauthorized link.
      publish({ ...snapshot, items, status: "ready", notFound: true });
      return;
    }
    const active = selected
      ?? items.find((item) => item.id === preferredId)
      ?? items.find((item) => item.kind === "personal");
    if (!active) throw new Error("워크스페이스를 불러오지 못했어요. 다시 시도해 주세요.");
    // The saved ID only suppresses duplicate switch notices across a full reload.
    const announce = selected && String(selected.id) !== readStoredString(`workspace:${userId}`);
    persist(active, userId);
    publish({ ...snapshot, items, active, status: "ready", notFound: false,
      message: announce
        ? workspaceSwitchMessage(selected.name) : snapshot.message });
  } catch (error: unknown) {
    if (version !== generation) return;
    publish({ ...snapshot, status: "error", error: error instanceof Error ? error.message : "워크스페이스를 불러오지 못했어요." });
  }
}

export async function reloadWorkspaces(): Promise<void> {
  if (snapshot.userId !== null) await initializeWorkspaces(snapshot.userId, null, snapshot.active?.id);
  if (snapshot.status === "error") throw new Error(snapshot.error ?? "워크스페이스를 불러오지 못했어요.");
}

function activateWorkspace(active: WorkspaceRow, userId: number, message: string | null): void {
  generation++;
  persist(active, userId);
  publish({ ...snapshot, active, status: "ready", notFound: false, error: null, message });
}

/** A validated membership from this account can be used before the next paint. */
export function selectKnownWorkspace(userId: number, requestedId: string | null): boolean {
  if (snapshot.userId !== userId) return false;
  const id = requestedId === null ? null : workspaceId(requestedId);
  const active = snapshot.items.find(item => requestedId === null ? item.kind === "personal" : item.id === id);
  if (!active) return false;
  if (active.id !== snapshot.active?.id || snapshot.notFound || snapshot.status !== "ready") {
    activateWorkspace(active, userId, active.id === snapshot.active?.id
      ? snapshot.message : workspaceSwitchMessage(active.name));
  }
  return true;
}

let revalidating: number | null = null;
/** A cached switch (selectKnownWorkspace) skips the server. When a request scoped to the active workspace answers
 *  "not a member" (removed while this tab was open), re-check the list once — boot then shows the existing 404. */
export function revalidateWorkspace(id: number): void {
  // Only a settled, still-valid scope: not while another link is being checked (it would discard that result)
  // and not after the 404 is already shown (a late 404 would re-run the check). A failed re-check ("error")
  // may try again on the next 404 — one at a time.
  if (snapshot.active?.id !== id || snapshot.userId === null || snapshot.status === "loading"
    || snapshot.notFound || revalidating === id) return;
  revalidating = id;
  void initializeWorkspaces(snapshot.userId, String(id)).finally(() => {
    if (revalidating === id) revalidating = null;
  });
}
// api/client.ts sends this (WORKSPACE_LOST_EVENT) — an event instead of an import keeps client → store one-way.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("annodock:workspace-lost", (event) => {
    const id = (event as CustomEvent<unknown>).detail;
    if (typeof id === "number") revalidateWorkspace(id);
  });
}

/** Same-document navigation lets captured uploads/saves finish in their original scope. */
export function switchWorkspace(id: number, message?: string): void {
  const active = snapshot.items.find((item) => item.id === id);
  if (!active || snapshot.userId === null) return;
  if (!navigateWithinApp(`/projects?ws=${active.id}`)) return;
  activateWorkspace(active, snapshot.userId, message ?? workspaceSwitchMessage(active.name));
}
