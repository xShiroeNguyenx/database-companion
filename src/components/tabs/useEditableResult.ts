import { useCallback, useState } from "react";
import { editableTarget, parseSingleTable, resolveTable, type EditableTarget, type NotEditable } from "../../lib/editableResult";
import { ipc } from "../../lib/ipc";
import { useResults } from "../../stores/results";
import type { Tab } from "../../stores/tabs";
import type { ColumnMeta, Engine, QueryResult } from "../../types/db";
import { errorMessage } from "../../types/db";

type Target = EditableTarget | NotEditable;

/** Which table the rows of a query tab can be written back to, if any. */
export function useEditableResult(tab: Tab, engine: Engine | undefined) {
  const [found, setFound] = useState<{ columns: ColumnMeta[]; target: Target } | null>(null);
  const columns = useResults((s) => s.byTab[tab.id]?.result?.columns);
  const { profileId } = tab;
  const { namespace } = tab.payload;

  const resolve = useCallback(
    async (sql: string, result: QueryResult) => {
      if (!profileId || !engine || result.columns.length === 0) return;
      const work = async (): Promise<Target> => {
        const query = parseSingleTable(sql, engine);
        if ("reason" in query) return query;
        const entity = resolveTable(query, engine, namespace);
        if ("reason" in entity) return entity;
        return editableTarget(query, entity, await ipc.describeEntity(profileId, entity), result.columns, engine);
      };
      const target = await work().catch((e): NotEditable => ({ reason: errorMessage(e) }));
      setFound({ columns: result.columns, target });
    },
    [profileId, engine, namespace],
  );

  // Only for the result it was worked out for: another one may be on screen by now.
  return { target: found && found.columns === columns ? found.target : null, resolve };
}
