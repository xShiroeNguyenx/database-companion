import { create } from "zustand";
import type { ParsedPlan } from "../lib/explainPlan";
import type { Engine } from "../types/db";

/** A plan put aside to compare with a later one. */
export interface KeptPlan {
  id: number;
  title: string;
  time: string;
  profileId: string;
  profileName: string;
  engine: Engine;
  sql: string;
  plan: ParsedPlan;
}

const MAX = 20;
let lastId = 0;

/** Kept until the app closes. Not saved: plans carry values from the queries. */
export const usePlans = create<{
  kept: KeptPlan[];
  keep: (plan: Omit<KeptPlan, "id" | "time">) => number;
  forget: (id: number) => void;
}>((set) => ({
  kept: [],
  keep: (plan) => {
    const id = ++lastId;
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    set((s) => ({ kept: [{ ...plan, id, time }, ...s.kept].slice(0, MAX) }));
    return id;
  },
  forget: (id) => set((s) => ({ kept: s.kept.filter((p) => p.id !== id) })),
}));
