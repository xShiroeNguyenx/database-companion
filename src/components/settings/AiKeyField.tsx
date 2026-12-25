import { useState } from "react";
import { useAiKeys } from "../../stores/aiKeys";
import { confirmAction, type AiProvider } from "../../stores/settings";
import { btn, btnPrimary, Field, inputCls } from "../ui";

/** API key of one provider. A saved key can be replaced or removed, not shown. */
export function AiKeyField({ provider, label, placeholder }: { provider: AiProvider; label: string; placeholder: string }) {
  const { saved, error, set } = useAiKeys();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const has = saved[provider];

  const store = async (key: string) => {
    setBusy(true);
    if (await set(provider, key)) setDraft("");
    setBusy(false);
  };

  return (
    <Field label={label}>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) void store(draft);
        }}
      >
        <input
          className={inputCls}
          type="password"
          autoComplete="off"
          placeholder={has ? "A key is saved. Type a new one to replace it" : placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button className={btnPrimary} type="submit" disabled={busy || !draft.trim()}>
          Save
        </button>
        {has && (
          <button
            className={btn}
            type="button"
            disabled={busy}
            onClick={async () => {
              if (await confirmAction(`Remove the saved ${label}?`)) await store("");
            }}
          >
            Remove
          </button>
        )}
      </form>
      {error && <p className="mt-1 text-[11px] text-red-400">{error}</p>}
    </Field>
  );
}
