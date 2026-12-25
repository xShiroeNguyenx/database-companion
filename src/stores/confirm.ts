import { create } from "zustand";

export interface YesNo {
  id: number;
  message: string;
  answer: (ok: boolean) => void;
}

export const useConfirm = create<{ asks: YesNo[] }>(() => ({ asks: [] }));

let lastId = 0;

/**
 * Ask yes or no in the app's own dialog. Never use `window.confirm`: Tauri's
 * dialog plugin replaces it with an async function, so its result is a
 * promise, which is always truthy, and nothing is ever asked.
 */
export function askYesNo(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const id = ++lastId;
    const answer = (ok: boolean) => {
      useConfirm.setState((s) => ({ asks: s.asks.filter((a) => a.id !== id) }));
      resolve(ok);
    };
    useConfirm.setState((s) => ({ asks: [...s.asks, { id, message, answer }] }));
  });
}
