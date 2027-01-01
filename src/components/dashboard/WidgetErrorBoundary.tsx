"use client";
import { Component, type ReactNode } from "react";
import { dashboardRetryDelay } from "@/lib/dashboard/retry-policy";

type Props = { children: ReactNode; label: string };
type State = { error: Error | null };

export class WidgetErrorBoundary extends Component<Props, State> {
  state: State = { error: null };
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[widget:${this.props.label}]`, error);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
    this.retryTimer = null;
    const delay = dashboardRetryDelay(error, this.retryAttempts);
    if (delay !== null) {
      this.retryAttempts++;
      this.retryTimer = setTimeout(this.retry, delay);
    }
  }

  componentWillUnmount() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
  }

  private retry = () => {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.retryTimer = null;
    this.setState({ error: null });
    // A remount may only show a loading state before the next request fails.
    // Reset the retry budget after a sustained healthy period instead.
    this.stableTimer = setTimeout(() => { this.retryAttempts = 0; this.stableTimer = null; }, 10 * 60_000);
  };

  private retryManually = () => { this.retryAttempts = 0; this.retry(); };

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
          <button type="button" className="mt-2 underline" onClick={this.retryManually}>
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
