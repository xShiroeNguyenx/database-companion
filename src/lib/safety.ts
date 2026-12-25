/** What the app asks before a dangerous statement, and how a connection is marked. */

import type { ConnectionProfile, Environment, NamespacePath, Risk } from "../types/db";

export const ENVIRONMENTS: { value: Environment; label: string; short: string }[] = [
  { value: "", label: "Not set", short: "" },
  { value: "production", label: "Production", short: "PROD" },
  { value: "staging", label: "Staging", short: "STAGING" },
  { value: "development", label: "Development", short: "DEV" },
];

export const isProduction = (p?: Pick<ConnectionProfile, "environment"> | null) => p?.environment === "production";

/** What has to be typed on production: the database, or the connection when there is no single one. */
export function nameToType(
  p: Pick<ConnectionProfile, "name" | "database" | "engine">,
  ns?: NamespacePath | null,
): string {
  if (p.engine === "sqlite" || p.engine === "redis") return p.name;
  return ns?.database || p.database || p.name;
}

export type Question = "none" | "confirm" | "type";

/**
 * `editor` = SQL the user typed. What the app's own dialogs run was already
 * shown and confirmed there, so it is only asked about again on production.
 */
export function questionFor(
  risks: Risk[],
  o: { production: boolean; editor: boolean; confirmDialogs: boolean },
): Question {
  if (risks.length === 0) return "none";
  if (o.production) return "type";
  return o.editor && o.confirmDialogs && risks.some((r) => r.kind === "no_where") ? "confirm" : "none";
}

export const typedRight = (typed: string, name: string) => typed.trim() === name.trim();
