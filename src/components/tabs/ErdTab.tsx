import { useCallback, useEffect, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK from "elkjs/lib/elk.bundled.js";
import { toPng } from "html-to-image";
import { save } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { useSettings } from "../../stores/settings";
import { useTabs, type Tab } from "../../stores/tabs";
import type { ErdTable } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, ErrorBanner, Spinner } from "../ui";

type TableNodeData = { table: ErdTable };

const ROW_H = 22;
const HEADER_H = 30;
const NODE_W = 230;

function TableNode({ data }: NodeProps) {
  const { table } = data as TableNodeData;
  return (
    <div className="rounded border border-zinc-600 bg-zinc-900 font-mono text-[11px] shadow-lg">
      <Handle type="target" position={Position.Left} className="!bg-sky-600" />
      <Handle type="source" position={Position.Right} className="!bg-sky-600" />
      <div
        className="truncate rounded-t border-b border-zinc-700 bg-zinc-800 px-2 font-semibold text-zinc-100"
        style={{ height: HEADER_H, lineHeight: `${HEADER_H}px` }}
      >
        {table.name}
      </div>
      <div>
        {table.columns.slice(0, 20).map((c) => (
          <div
            key={c.name}
            className="flex justify-between gap-3 px-2 text-zinc-300"
            style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}
          >
            <span className="truncate">
              {c.is_pk && <span className="mr-1 text-amber-400">🔑</span>}
              {c.name}
            </span>
            <span className="truncate text-zinc-500">{c.data_type}</span>
          </div>
        ))}
        {table.columns.length > 20 && (
          <div className="px-2 text-zinc-600" style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}>
            … {table.columns.length - 20} more
          </div>
        )}
      </div>
    </div>
  );
}

const nodeTypes = { table: TableNode };

export function ErdTab({ tab }: { tab: Tab }) {
  const tabs = useTabs();
  const theme = useSettings((s) => s.theme);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const flowRef = useRef<HTMLDivElement>(null);

  const exportPng = async () => {
    const el = flowRef.current?.querySelector<HTMLElement>(".react-flow__viewport");
    if (!el) return;
    const path = await save({
      defaultPath: `erd-${tab.payload.namespace?.schema ?? tab.payload.namespace?.database ?? "schema"}.png`,
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!path) return;
    setExporting(true);
    try {
      const dataUrl = await toPng(el, {
        backgroundColor: theme === "light" ? "#ffffff" : "#18181b",
        pixelRatio: 2,
      });
      await ipc.saveBinaryFile(path, dataUrl.split(",", 2)[1]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const namespace = tab.payload.namespace ?? {};
  const profileId = tab.profileId!;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const tables = await ipc.erdSchema(profileId, namespace);
      const isLight = useSettings.getState().theme === "light";
      const labelBg = isLight ? "#ffffff" : "#18181b";

      // elk auto-layout (layered, left-to-right follows FK direction).
      const elk = new ELK();
      const heightOf = (t: ErdTable) =>
        HEADER_H + ROW_H * Math.min(t.columns.length, 21) + 6;
      const graph = {
        id: "root",
        layoutOptions: {
          "elk.algorithm": "layered",
          "elk.direction": "RIGHT",
          "elk.spacing.nodeNode": "60",
          "elk.layered.spacing.nodeNodeBetweenLayers": "90",
        },
        children: tables.map((t) => ({ id: t.name, width: NODE_W, height: heightOf(t) })),
        edges: tables.flatMap((t) =>
          t.foreign_keys
            .filter((fk) => tables.some((x) => x.name === fk.ref_table))
            .map((fk, i) => ({
              id: `${t.name}-${fk.name}-${i}`,
              sources: [t.name],
              targets: [fk.ref_table],
            })),
        ),
      };
      const layout = await elk.layout(graph);
      const pos: Record<string, { x: number; y: number }> = {};
      for (const c of layout.children ?? []) {
        pos[c.id] = { x: c.x ?? 0, y: c.y ?? 0 };
      }

      setNodes(
        tables.map((t) => ({
          id: t.name,
          type: "table",
          position: pos[t.name] ?? { x: 0, y: 0 },
          data: { table: t },
        })),
      );
      setEdges(
        tables.flatMap((t) =>
          t.foreign_keys
            .filter((fk) => tables.some((x) => x.name === fk.ref_table))
            .map((fk, i) => ({
              id: `${t.name}-${fk.name}-${i}`,
              source: t.name,
              target: fk.ref_table,
              label: fk.columns.join(","),
              labelStyle: { fill: isLight ? "#52525b" : "#a1a1aa", fontSize: 10 },
              labelBgStyle: { fill: labelBg },
              style: { stroke: "#0284c7" },
              animated: false,
            })),
        ),
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [profileId, namespace.database, namespace.schema]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error) return <ErrorBanner message={error} />;
  if (nodes.length === 0) {
    return <div className="p-4 text-sm text-zinc-500">No tables in this schema.</div>;
  }

  return (
    <div className="relative h-full" ref={flowRef}>
      <div className="absolute right-2 top-2 z-10">
        <button className={btn} onClick={() => void exportPng()} disabled={exporting}>
          {exporting ? "Exporting…" : "Export PNG"}
        </button>
      </div>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        minZoom={0.1}
        colorMode={theme}
        onNodeDoubleClick={(_, node) => {
          tabs.open({
            kind: "designer",
            title: `Design · ${node.id}`,
            profileId,
            payload: { namespace, entity: { namespace, name: node.id } },
          });
        }}
        onNodesChange={(changes) => {
          setNodes((ns) =>
            ns.map((n) => {
              const ch = changes.find(
                (c) => c.type === "position" && "id" in c && c.id === n.id,
              );
              if (ch && ch.type === "position" && ch.position) {
                return { ...n, position: ch.position };
              }
              return n;
            }),
          );
        }}
      >
        <Background color={theme === "light" ? "#d4d4d8" : "#27272a"} />
        <Controls />
      </ReactFlow>
    </div>
  );
}
