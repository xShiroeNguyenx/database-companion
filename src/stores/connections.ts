import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { Capabilities, ConnectionProfile } from "../types/db";
import { errorMessage } from "../types/db";
import { forgetProfileViews } from "./tableViews";

interface ConnState {
  connected: boolean;
  caps?: Capabilities;
  error?: string;
  /** Epoch ms of the connect that opened it (unknown for a reload of an open one). */
  since?: number;
}

interface ConnectionsStore {
  profiles: ConnectionProfile[];
  states: Record<string, ConnState>;
  /** Profile id being edited in the dialog; "new" for a fresh one. */
  editing: ConnectionProfile | null;
  dialogOpen: boolean;

  refresh: () => Promise<void>;
  save: (profile: ConnectionProfile, password?: string, sshSecret?: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  connect: (id: string, password?: string, sshSecret?: string) => Promise<Capabilities>;
  disconnect: (id: string) => Promise<void>;
  markDisconnected: (id: string, error: string) => void;
  openDialog: (profile: ConnectionProfile | null) => void;
  closeDialog: () => void;
}

export const useConnections = create<ConnectionsStore>((set, get) => ({
  profiles: [],
  states: {},
  editing: null,
  dialogOpen: false,

  refresh: async () => {
    const [profiles, connectedIds] = await Promise.all([
      ipc.profilesList(),
      ipc.connectedIds(),
    ]);
    const states = { ...get().states };
    for (const id of connectedIds) {
      states[id] = { ...(states[id] ?? {}), connected: true };
    }
    set({ profiles, states });
  },

  save: async (profile, password, sshSecret) => {
    const before = get().profiles.find((p) => p.id === profile.id);
    const profiles = await ipc.profileSave(profile, password, sshSecret);
    set({ profiles });
    // The open connection would keep the old mode under the new label.
    if (before && !!before.read_only !== !!profile.read_only && get().states[profile.id]?.connected) {
      await get().disconnect(profile.id);
    }
  },

  remove: async (id) => {
    const profiles = await ipc.profileDelete(id);
    const states = { ...get().states };
    delete states[id];
    set({ profiles, states });
    forgetProfileViews(id);
  },

  connect: async (id, password, sshSecret) => {
    try {
      const caps = await ipc.connect(id, password, sshSecret);
      set((s) => ({ states: { ...s.states, [id]: { connected: true, caps, since: Date.now() } } }));
      return caps;
    } catch (e) {
      set((s) => ({
        states: { ...s.states, [id]: { connected: false, error: errorMessage(e) } },
      }));
      throw e;
    }
  },

  disconnect: async (id) => {
    await ipc.disconnect(id);
    set((s) => ({ states: { ...s.states, [id]: { connected: false } } }));
  },

  markDisconnected: (id, error) =>
    set((s) => ({ states: { ...s.states, [id]: { connected: false, error } } })),

  openDialog: (profile) => set({ editing: profile, dialogOpen: true }),
  closeDialog: () => set({ editing: null, dialogOpen: false }),
}));

/** Whether the open connection refuses to write; for a closed one, whether it will. */
export function useReadOnly(profileId: string | null | undefined): boolean {
  return useConnections((s) => {
    if (!profileId) return false;
    return s.states[profileId]?.caps?.read_only ?? s.profiles.find((p) => p.id === profileId)?.read_only ?? false;
  });
}
