import type { ReactNode } from "react";

export function Modal({
  title,
  children,
  onClose,
  wide,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`max-h-[85vh] ${wide ? "w-[780px]" : "w-[460px]"} overflow-auto rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl`}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
          <h2 className="text-sm font-semibold text-zinc-200">{title}</h2>
          <button
            onClick={onClose}
            className="rounded px-2 py-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            ✕
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

export const btn =
  "rounded bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed";
export const btnPrimary =
  "rounded bg-sky-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-600 disabled:opacity-40 disabled:cursor-not-allowed";
export const btnDanger =
  "rounded bg-red-900/70 px-3 py-1.5 text-xs text-red-200 hover:bg-red-800 disabled:opacity-40";
export const inputCls =
  "w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-sky-600";
export const labelCls = "mb-1 block text-[11px] font-medium text-zinc-400";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mb-3">
      <label className={labelCls}>{label}</label>
      {children}
    </div>
  );
}

export function Spinner() {
  return (
    <div className="flex items-center justify-center p-6">
      <div className="size-5 animate-spin rounded-full border-2 border-zinc-600 border-t-sky-500" />
    </div>
  );
}

export function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="m-2 whitespace-pre-wrap rounded border border-red-900 bg-red-950/50 px-3 py-2 font-mono text-xs text-red-300">
      {message}
    </div>
  );
}
