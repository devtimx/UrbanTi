import { create } from 'zustand';
import type { SyncEngineSnapshot } from '@/sync/sync-engine';

interface SyncStateStore {
  snapshot: SyncEngineSnapshot | null;
  setSnapshot: (snapshot: SyncEngineSnapshot) => void;
}

/** Ephemeral UI mirror of the terminal sync engine snapshot. */
export const useSyncStore = create<SyncStateStore>((set) => ({
  snapshot: null,
  setSnapshot: (snapshot) => set({ snapshot }),
}));
