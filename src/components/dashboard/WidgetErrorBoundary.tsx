"use client";
import { Component, type ReactNode } from "react";

type Props = { children: ReactNode; label: string };
type State = { error: Error | null };

export class WidgetErrorBoundary extends Component<Props, State> {
  state: State = { error: null };
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[widget:${this.props.label}]`, error);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(this.retry, 60_000);
  }

  componentWillUnmount() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  private retry = () => {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return (
        <div
          className="rounded-lg p-4 text-xs"
          style={{
            background: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.25)",
            color: "#fca5a5",
          }}
        >
          <div className="font-semibold mb-1" style={{ color: "#ef4444" }}>
            {this.props.label} failed to render
          </div>
          <div className="opacity-80">This widget is temporarily unavailable.</div>
          <button type="button" className="mt-2 underline" onClick={this.retry}>
            Try again
          </button>
          <div className="mt-1 opacity-70">This widget will also retry automatically.</div>
        </div>
      );
    }
    return this.props.children;
  }
}
