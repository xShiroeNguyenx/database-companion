import { useEffect, useState } from "react";
import { inputCls } from "../ui";

/** Compact input for table cells. */
export const cellInput = `${inputCls} py-1`;

/**
 * Text input that reports its value when editing ends (blur or Enter), for
 * values that only make sense complete: a column name used by indexes, or a
 * column list that would lose its trailing comma while being typed.
 */
export function CommitInput({
  value,
  onCommit,
  className = cellInput,
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "onBlur"> & {
  value: string;
  /** Return false to refuse the text and put the old value back. */
  onCommit: (v: string) => boolean | void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <input
      {...rest}
      className={className}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== value && onCommit(text) === false) setText(value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

export function RowButton({
  label,
  title,
  onClick,
  disabled,
  danger,
}: {
  label: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`rounded px-1.5 py-0.5 text-xs disabled:opacity-25 ${
        danger ? "text-red-400 hover:bg-red-950" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
      }`}
    >
      {label}
    </button>
  );
}
