// One-off queries for dialogs and tool tabs: first batch of rows as values or
// text, with the backend cursor closed straight away.

import type { DbValue, NamespacePath } from "../types/db";
import { displayValue } from "../types/db";
import { ipc } from "./ipc";

/** Cell as text; NULL stays null. */
export const cellText = (v: DbValue | undefined): string | null =>
  !v || v.t === "Null" ? null : displayValue(v);

export async function fetchRows(
  profileId: string,
  sql: string,
  opts: { namespace?: NamespacePath; batch_size?: number; query_id?: string; full_values?: boolean } = {},
): Promise<DbValue[][]> {
  const r = await ipc.executeQuery(profileId, { kind: "Sql", text: sql }, opts);
  if (r.session_id) void ipc.closeSession(r.session_id).catch(() => {});
  return r.rows;
}

export async function fetchText(
  profileId: string,
  sql: string,
  opts: { namespace?: NamespacePath; batch_size?: number; query_id?: string; full_values?: boolean } = {},
): Promise<(string | null)[][]> {
  return (await fetchRows(profileId, sql, opts)).map((r) => r.map(cellText));
}
