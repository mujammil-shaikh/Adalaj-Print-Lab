/**
 * Automatic Cloud Server Sync Client (Turso / Vercel /api/sync)
 * Keeps all browsers and devices live-synchronized automatically without manual codes or local-only state.
 */

import type { UniversalDatabaseSnapshot } from './db';

export type ServerSyncState = 'idle' | 'syncing' | 'synced' | 'offline' | 'error';

export interface ServerSyncStatus {
  state: ServerSyncState;
  revision: number;
  lastSyncedAt: string | null;
  errorMessage?: string;
}

const LOCAL_REVISION_KEY = 'als_server_sync_revision';
const LOCAL_DIRTY_KEY = 'als_server_sync_dirty';
const LOCAL_LAST_SYNCED_KEY = 'als_server_last_synced_at';
const WORKSPACE_ID = 'adalaj_main';

export const CLIENT_TAB_ID: string =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

let currentStatus: ServerSyncStatus = {
  state: 'idle',
  revision: typeof window !== 'undefined' ? Number(localStorage.getItem(LOCAL_REVISION_KEY) || 0) : 0,
  lastSyncedAt: typeof window !== 'undefined' ? localStorage.getItem(LOCAL_LAST_SYNCED_KEY) : null,
};

const statusListeners = new Set<(status: ServerSyncStatus) => void>();

function updateStatus(partial: Partial<ServerSyncStatus>) {
  currentStatus = { ...currentStatus, ...partial };
  statusListeners.forEach(fn => {
    try {
      fn(currentStatus);
    } catch {
      // ignore listener errors
    }
  });
}

export function getServerSyncStatus(): ServerSyncStatus {
  return currentStatus;
}

export function subscribeServerSyncStatus(listener: (status: ServerSyncStatus) => void): () => void {
  statusListeners.add(listener);
  listener(currentStatus);
  return () => {
    statusListeners.delete(listener);
  };
}

let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let isPushInFlight = false;
let pendingSnapshotForPush: UniversalDatabaseSnapshot | null = null;
let isPullInFlight = false;

export type RestoreSnapshotFn = (snapshot: UniversalDatabaseSnapshot) => Promise<boolean>;
export type GetSnapshotFn = () => Promise<UniversalDatabaseSnapshot | null>;

/**
 * Push the complete local snapshot to the cloud server.
 * Coalesces rapid sequential calls so only the latest snapshot is transmitted.
 */
export async function pushSnapshotToServer(snapshot: UniversalDatabaseSnapshot): Promise<{
  ok: boolean;
  revision?: number;
  updatedAt?: string;
}> {
  if (typeof window === 'undefined' || !snapshot?.tables) {
    return { ok: false };
  }

  try {
    localStorage.setItem(LOCAL_DIRTY_KEY, '1');
  } catch {
    // ignore storage errors
  }

  if (isPushInFlight) {
    pendingSnapshotForPush = snapshot;
    return { ok: true };
  }

  isPushInFlight = true;
  updateStatus({ state: 'syncing', errorMessage: undefined });

  try {
    let toSend: UniversalDatabaseSnapshot | null = snapshot;
    let lastRevision = currentStatus.revision;
    let lastUpdatedAt = currentStatus.lastSyncedAt || new Date().toISOString();

    while (toSend) {
      pendingSnapshotForPush = null;
      const res = await fetch(`/api/sync?workspace=${encodeURIComponent(WORKSPACE_ID)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          workspace: WORKSPACE_ID,
          clientId: CLIENT_TAB_ID,
          snapshot: toSend,
        }),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      if (!data.ok) {
        throw new Error(data.error || 'Server rejected sync');
      }

      lastRevision = Number(data.revision || lastRevision + 1);
      lastUpdatedAt = data.updatedAt || new Date().toISOString();

      try {
        localStorage.setItem(LOCAL_REVISION_KEY, String(lastRevision));
        localStorage.setItem(LOCAL_LAST_SYNCED_KEY, lastUpdatedAt);
      } catch {
        // ignore
      }

      toSend = pendingSnapshotForPush;
    }

    try {
      localStorage.removeItem(LOCAL_DIRTY_KEY);
    } catch {
      // ignore
    }

    updateStatus({
      state: 'synced',
      revision: lastRevision,
      lastSyncedAt: lastUpdatedAt,
      errorMessage: undefined,
    });

    return { ok: true, revision: lastRevision, updatedAt: lastUpdatedAt };
  } catch (err: any) {
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    updateStatus({
      state: isOffline ? 'offline' : 'error',
      errorMessage: err?.message || 'Unable to reach cloud sync server',
    });
    return { ok: false };
  } finally {
    isPushInFlight = false;
  }
}

/**
 * Schedule an automatic push after edits settle.
 */
export function scheduleServerSyncPush(snapshot: UniversalDatabaseSnapshot, immediate = false) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(LOCAL_DIRTY_KEY, '1');
  } catch {
    // ignore
  }

  if (pushDebounceTimer) {
    clearTimeout(pushDebounceTimer);
    pushDebounceTimer = null;
  }

  if (immediate) {
    void pushSnapshotToServer(snapshot);
    return;
  }

  pushDebounceTimer = setTimeout(() => {
    pushDebounceTimer = null;
    void pushSnapshotToServer(snapshot);
  }, 350);
}

function clearStaleLocalTemplateDrafts() {
  if (typeof window === 'undefined') return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k === 'als_active_template_draft' || k.startsWith('als_draft_'))) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach(k => localStorage.removeItem(k));
  } catch {
    // ignore
  }
}

/**
 * Pull latest snapshot from cloud server if server is newer or uninitialized locally.
 */
export async function pullSnapshotFromServer(
  restoreFn: RestoreSnapshotFn,
  getSnapshotFn: GetSnapshotFn,
  options?: { forceApply?: boolean }
): Promise<{ updated: boolean; revision: number }> {
  if (typeof window === 'undefined' || isPullInFlight) {
    return { updated: false, revision: currentStatus.revision };
  }

  isPullInFlight = true;
  if (currentStatus.state === 'idle') {
    updateStatus({ state: 'syncing' });
  }

  try {
    const res = await fetch(`/api/sync?workspace=${encodeURIComponent(WORKSPACE_ID)}&_t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.error || 'Sync read failed');
    }

    if (!data.hasData || !data.snapshot?.tables) {
      // Server is completely empty — seed it from our current local database
      const localSnapshot = await getSnapshotFn();
      if (localSnapshot) {
        const pushRes = await pushSnapshotToServer(localSnapshot);
        return { updated: false, revision: pushRes.revision || 1 };
      }
      updateStatus({ state: 'synced', revision: 0 });
      return { updated: false, revision: 0 };
    }

    const serverRevision = Number(data.revision || 0);
    const localRevision = Number(localStorage.getItem(LOCAL_REVISION_KEY) || 0);
    const isDirty = localStorage.getItem(LOCAL_DIRTY_KEY) === '1';
    const localLastSaved = localStorage.getItem('als_universal_last_saved');
    const serverUpdatedAt = data.updatedAt || data.snapshot?.timestamp;

    // If we have unpushed offline edits and they are strictly newer than server, push them up
    if (
      !options?.forceApply &&
      isDirty &&
      localRevision > 0 &&
      localLastSaved &&
      serverUpdatedAt &&
      new Date(localLastSaved).getTime() > new Date(serverUpdatedAt).getTime()
    ) {
      const localSnapshot = await getSnapshotFn();
      if (localSnapshot) {
        await pushSnapshotToServer(localSnapshot);
        return { updated: false, revision: currentStatus.revision };
      }
    }

    const shouldApplyServer =
      Boolean(options?.forceApply) ||
      localRevision === 0 ||
      (serverRevision > localRevision && data.clientId !== CLIENT_TAB_ID);

    if (shouldApplyServer) {
      clearStaleLocalTemplateDrafts();
      const restored = await restoreFn(data.snapshot);
      if (restored) {
        try {
          localStorage.setItem(LOCAL_REVISION_KEY, String(serverRevision));
          localStorage.setItem(LOCAL_LAST_SYNCED_KEY, serverUpdatedAt || new Date().toISOString());
          localStorage.removeItem(LOCAL_DIRTY_KEY);
        } catch {
          // ignore
        }
        updateStatus({
          state: 'synced',
          revision: serverRevision,
          lastSyncedAt: serverUpdatedAt || new Date().toISOString(),
          errorMessage: undefined,
        });
        window.dispatchEvent(
          new CustomEvent('als_remote_sync_applied', {
            detail: { revision: serverRevision, updatedAt: serverUpdatedAt },
          })
        );
        return { updated: true, revision: serverRevision };
      }
    }

    try {
      localStorage.setItem(LOCAL_REVISION_KEY, String(serverRevision));
      if (serverUpdatedAt) {
        localStorage.setItem(LOCAL_LAST_SYNCED_KEY, serverUpdatedAt);
      }
    } catch {
      // ignore
    }
    updateStatus({
      state: 'synced',
      revision: serverRevision,
      lastSyncedAt: serverUpdatedAt || currentStatus.lastSyncedAt,
      errorMessage: undefined,
    });
    return { updated: false, revision: serverRevision };
  } catch (err: any) {
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    updateStatus({
      state: isOffline ? 'offline' : 'error',
      errorMessage: err?.message || 'Cloud sync unavailable',
    });
    return { updated: false, revision: currentStatus.revision };
  } finally {
    isPullInFlight = false;
  }
}

/**
 * Lightweight check (~80 bytes) for remote updates from other browsers/devices.
 */
export async function pollServerForRemoteChanges(
  restoreFn: RestoreSnapshotFn,
  getSnapshotFn: GetSnapshotFn
): Promise<boolean> {
  if (typeof window === 'undefined' || isPushInFlight || isPullInFlight) return false;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateStatus({ state: 'offline' });
    return false;
  }

  try {
    const res = await fetch(
      `/api/sync?workspace=${encodeURIComponent(WORKSPACE_ID)}&metaOnly=1&_t=${Date.now()}`,
      { method: 'GET', cache: 'no-store' }
    );
    if (!res.ok) return false;

    const meta = await res.json();
    if (!meta.ok) return false;

    const serverRevision = Number(meta.revision || 0);
    const localRevision = Number(localStorage.getItem(LOCAL_REVISION_KEY) || 0);

    if (meta.hasData && (localRevision === 0 || (serverRevision > localRevision && meta.clientId !== CLIENT_TAB_ID))) {
      const pulled = await pullSnapshotFromServer(restoreFn, getSnapshotFn, { forceApply: true });
      return pulled.updated;
    }

    if (currentStatus.state !== 'synced' || (serverRevision > 0 && currentStatus.revision !== serverRevision)) {
      updateStatus({
        state: 'synced',
        revision: serverRevision || currentStatus.revision,
        lastSyncedAt: meta.updatedAt || currentStatus.lastSyncedAt,
      });
    }
    return false;
  } catch {
    return false;
  }
}
