/** SQL snippets persisted in localStorage, shared across query tabs. */
export interface Snippet {
  name: string;
  sql: string;
}

const KEY = "dbc.snippets";

export function loadSnippets(): Snippet[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((s) => s && typeof s.name === "string") : [];
  } catch {
    return [];
  }
}

export function saveSnippets(snippets: Snippet[]): void {
  localStorage.setItem(KEY, JSON.stringify(snippets));
}

export function addSnippet(name: string, sql: string): Snippet[] {
  const next = loadSnippets().filter((s) => s.name !== name);
  next.push({ name, sql });
  next.sort((a, b) => a.name.localeCompare(b.name));
  saveSnippets(next);
  return next;
}

export function deleteSnippet(name: string): Snippet[] {
  const next = loadSnippets().filter((s) => s.name !== name);
  saveSnippets(next);
  return next;
}
