import { create } from "zustand";
import { ipc } from "../lib/ipc";
import { isProduction, nameToType, questionFor } from "../lib/safety";
import type { ConnectionProfile, NamespacePath, QueryInput, Risk } from "../types/db";
import { useConnections } from "./connections";
import { useSettings } from "./settings";

/** A question on screen: see `GuardDialog`. */
export interface Ask {
  id: number;
  profile: ConnectionProfile;
  risks: Risk[];
  /** Has to be typed to go on; null = a plain yes or no. */
  name: string | null;
  answer: (ok: boolean) => void;
}

export const useGuard = create<{ asks: Ask[] }>(() => ({ asks: [] }));

let lastId = 0;

function ask(profile: ConnectionProfile, risks: Risk[], name: string | null): Promise<boolean> {
  return new Promise((resolve) => {
    const item: Ask = {
      id: ++lastId,
      profile,
      risks,
      name,
      answer: (ok) => {
        useGuard.setState((s) => ({ asks: s.asks.filter((a) => a !== item) }));
        resolve(ok);
      },
    };
    useGuard.setState((s) => ({ asks: [...s.asks, item] }));
  });
}

const profileOf = (id: string) => useConnections.getState().profiles.find((p) => p.id === id);

/** Ask about something the user typed. False = do not run it. */
export async function guardInput(profileId: string, input: QueryInput, ns?: NamespacePath | null): Promise<boolean> {
  const profile = profileOf(profileId);
  if (!profile) return true;
  const risks = await ipc.queryRisks(profileId, input);
  const { confirmDialogs } = useSettings.getState();
  const q = questionFor(risks, { production: isProduction(profile), editor: true, confirmDialogs });
  return q === "none" || ask(profile, risks, q === "type" ? nameToType(profile, ns) : null);
}

/** Statements an app dialog is about to run: asked about on production only. */
export async function guardStatements(profileId: string, statements: string[]): Promise<boolean> {
  const profile = profileOf(profileId);
  if (!profile || !isProduction(profile)) return true;
  const risks = await ipc.statementRisks(profileId, statements);
  return risks.length === 0 || ask(profile, risks, nameToType(profile));
}

/** A job whose statements are not known here (a SQL file, an import): production only. */
export async function guardJob(profileId: string, ns: NamespacePath | null, what: string): Promise<boolean> {
  const profile = profileOf(profileId);
  if (!profile || !isProduction(profile)) return true;
  return ask(profile, [{ kind: "destructive", statement: what }], nameToType(profile, ns));
}
