import { useState } from "react";
import { Field, Modal, btn, btnPrimary, inputCls } from "../ui";
import { useSettings } from "../../stores/settings";
import { forgetAllViews } from "../../stores/tableViews";
import { LogFileSettings, ShortcutsSection } from "./ShortcutsSection";
import { PluginsSection } from "./PluginsSection";
import { SharingSection } from "./SharingSection";
import { UpdatesSection } from "./UpdatesSection";

const SECTIONS = [
  { key: "general", label: "General", icon: "⚙" },
  { key: "shortcuts", label: "Shortcuts", icon: "⌨" },
  { key: "ai", label: "AI SQL", icon: "✨" },
  { key: "plugins", label: "Plugins", icon: "🧩" },
  { key: "sharing", label: "Sharing", icon: "👥" },
  { key: "updates", label: "Updates", icon: "⬆" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

/** Application preferences, plugins, team sharing and in-app updates. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const s = useSettings();
  const [section, setSection] = useState<SectionKey>(s.dialogSection);

  return (
    <Modal title="Settings" onClose={onClose} wide>
      <div className="flex gap-4">
        <nav className="w-36 shrink-0 space-y-0.5">
          {SECTIONS.map((sec) => (
            <button
              key={sec.key}
              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                section === sec.key
                  ? "bg-sky-700 text-white"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              }`}
              onClick={() => setSection(sec.key)}
            >
              <span className="w-4 text-center">{sec.icon}</span>
              {sec.label}
            </button>
          ))}
        </nav>

        <div className="min-h-[22rem] min-w-0 flex-1">
          {section === "general" && (
            <>
              <Field label="Rows per fetch (batch size)">
                <input
                  className={inputCls}
                  type="number"
                  min={50}
                  max={100000}
                  step={50}
                  value={s.batchSize}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 1) s.update({ batchSize: Math.round(n) });
                  }}
                />
                <p className="mt-1 text-[11px] text-zinc-500">
                  Rows loaded per page when browsing tables or running queries.
                </p>
              </Field>

              <Field label="Editor font size (px)">
                <input
                  className={inputCls}
                  type="number"
                  min={8}
                  max={32}
                  step={1}
                  value={s.editorFontSize}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 8 && n <= 32) {
                      s.update({ editorFontSize: Math.round(n) });
                    }
                  }}
                />
              </Field>

              <Field label="Theme">
                <div className="flex gap-2">
                  {(["dark", "light"] as const).map((mode) => (
                    <button
                      key={mode}
                      className={s.theme === mode ? btnPrimary : btn}
                      onClick={() => s.update({ theme: mode })}
                    >
                      {mode === "dark" ? "🌙 Dark" : "☀️ Light"}
                    </button>
                  ))}
                </div>
              </Field>

              <label className="mt-1 flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={s.confirmDialogs}
                  onChange={(e) => s.update({ confirmDialogs: e.target.checked })}
                />
                Confirm before destructive actions (drop / truncate / delete)
              </label>
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={s.wordWrap}
                  onChange={(e) => s.update({ wordWrap: e.target.checked })}
                />
                Wrap long lines in the SQL editor
              </label>
              <div className="mt-2 flex items-center gap-3 text-xs text-zinc-300">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={s.rememberViews}
                    onChange={(e) => {
                      s.update({ rememberViews: e.target.checked });
                      if (!e.target.checked) forgetAllViews();
                    }}
                  />
                  Reopen tables with their last filter, order and hidden columns
                </label>
                {s.rememberViews && (
                  <button className="text-[11px] text-zinc-500 hover:text-zinc-300" onClick={forgetAllViews}>
                    forget all now
                  </button>
                )}
              </div>
              <LogFileSettings />
            </>
          )}

          {section === "shortcuts" && <ShortcutsSection />}

          {section === "ai" && (
            <>
              <Field label="Provider">
                <div className="flex gap-2">
                  {(["claude", "gemini"] as const).map((p) => (
                    <button
                      key={p}
                      className={s.aiProvider === p ? btnPrimary : btn}
                      onClick={() => s.update({ aiProvider: p })}
                    >
                      {p === "claude" ? "Claude" : "Gemini"}
                    </button>
                  ))}
                </div>
              </Field>

              {s.aiProvider === "claude" ? (
                <>
                  <Field label="Anthropic API key">
                    <input
                      className={inputCls}
                      type="password"
                      placeholder="sk-ant-…"
                      value={s.aiApiKey}
                      onChange={(e) => s.update({ aiApiKey: e.target.value })}
                    />
                  </Field>
                  <Field label="Model">
                    <input
                      className={inputCls}
                      value={s.aiModel}
                      onChange={(e) => s.update({ aiModel: e.target.value })}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Gemini API key">
                    <input
                      className={inputCls}
                      type="password"
                      placeholder="AIza…"
                      value={s.geminiApiKey}
                      onChange={(e) => s.update({ geminiApiKey: e.target.value })}
                    />
                  </Field>
                  <Field label="Model">
                    <input
                      className={inputCls}
                      value={s.geminiModel}
                      onChange={(e) => s.update({ geminiModel: e.target.value })}
                    />
                  </Field>
                </>
              )}
              <p className="text-[11px] leading-5 text-zinc-500">
                Keys are stored locally in this app and never included in exported workspaces.
                Used for NL→SQL, Explain, Optimize and the AI chat in the query editor — each call
                sends your schema (table and column names) to the provider.
              </p>
            </>
          )}

          {section === "plugins" && <PluginsSection />}
          {section === "sharing" && <SharingSection />}
          {section === "updates" && <UpdatesSection />}
        </div>
      </div>

      <div className="mt-5 flex items-center justify-between border-t border-zinc-800 pt-3">
        <button className="text-[11px] text-zinc-500 hover:text-zinc-300" onClick={() => s.reset()}>
          Reset preferences to defaults
        </button>
        <button className={btnPrimary} onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
