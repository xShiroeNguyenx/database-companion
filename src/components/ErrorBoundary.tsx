import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** Shown in the header so it's obvious which part failed. */
  label?: string;
}

interface State {
  error: Error | null;
  stack: string;
}

/**
 * Catches render-time crashes so a broken panel shows what went wrong instead
 * of leaving a blank window with nothing to go on. Scoped per tab, so one bad
 * tab never takes the whole app down.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, stack: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep it in the webview console too, for devtools.
    console.error("Render error:", error, info.componentStack);
    this.setState({ stack: info.componentStack ?? "" });
  }

  render() {
    const { error, stack } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex h-full flex-col gap-3 overflow-auto p-6">
        <div className="text-sm font-medium text-red-300">
          ⚠ {this.props.label ?? "This panel"} failed to render
        </div>
        <pre className="whitespace-pre-wrap rounded border border-red-900 bg-red-950/40 p-3 font-mono text-xs text-red-200">
          {error.message || String(error)}
        </pre>
        <button
          className="w-fit rounded bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
          onClick={() => this.setState({ error: null, stack: "" })}
        >
          Try again
        </button>
        {stack && (
          <details className="text-[11px] text-zinc-500">
            <summary className="cursor-pointer">Component stack</summary>
            <pre className="mt-1 whitespace-pre-wrap font-mono">{stack}</pre>
          </details>
        )}
        <p className="text-[11px] text-zinc-600">
          The rest of the app is unaffected — other tabs keep working.
        </p>
      </div>
    );
  }
}
