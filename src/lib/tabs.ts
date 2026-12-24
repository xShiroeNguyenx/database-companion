/** The tab to show after closing some: the active one if it stays, else its nearest neighbour. */
export function activeAfterClose(
  ids: string[],
  activeId: string | null,
  closed: ReadonlySet<string>,
): string | null {
  if (activeId && !closed.has(activeId)) return activeId;
  const at = activeId ? ids.indexOf(activeId) : -1;
  const open = (id: string) => !closed.has(id);
  return ids.slice(at + 1).find(open) ?? ids.slice(0, Math.max(at, 0)).reverse().find(open) ?? null;
}
