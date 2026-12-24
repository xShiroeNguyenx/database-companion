import type { EntityPath } from "../types/db";
import { EMPTY_VIEW, parseViews, putView, viewKey, withoutProfile, type StoredViews, type TableView } from "../lib/tableView";
import { useSettings } from "./settings";

// Not part of an exported workspace: a filter can contain personal data.
const STORAGE_KEY = "dbc.tableViews";

const load = (): StoredViews => parseViews(localStorage.getItem(STORAGE_KEY));

function store(all: StoredViews) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Quota / disabled storage: the table opens without its last view.
  }
}

/** How the table was last looked at; an empty view when that is not remembered. */
export function readTableView(profileId: string, entity: EntityPath): TableView {
  if (!useSettings.getState().rememberViews) return EMPTY_VIEW;
  return load()[viewKey(profileId, entity)] ?? EMPTY_VIEW;
}

export function saveTableView(profileId: string, entity: EntityPath, view: TableView) {
  if (useSettings.getState().rememberViews) store(putView(load(), viewKey(profileId, entity), view, Date.now()));
}

export function forgetProfileViews(profileId: string) {
  store(withoutProfile(load(), profileId));
}

export function forgetAllViews() {
  store({});
}
