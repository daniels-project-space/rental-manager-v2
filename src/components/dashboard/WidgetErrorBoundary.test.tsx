import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WidgetErrorBoundary } from "./WidgetErrorBoundary";

describe("dashboard widget failure isolation", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("offers a retry and automatically retries an isolated failure", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const widget = new WidgetErrorBoundary({ label: "Availability", children: <span>healthy</span> });
    vi.spyOn(widget, "setState").mockImplementation((next: any) => {
      const patch = typeof next === "function" ? next(widget.state, widget.props) : next;
      widget.state = { ...widget.state, ...patch };
    });
    widget.state = WidgetErrorBoundary.getDerivedStateFromError(new Error("temporary sync failure"));
    widget.componentDidCatch(widget.state.error!);
    expect(renderToStaticMarkup(widget.render())).toContain("Try again");
    expect(widget.state.error).not.toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(widget.state.error).toBeNull();
    expect(renderToStaticMarkup(widget.render())).toContain("healthy");
    widget.componentWillUnmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops automatic retries for permission failures and bounds repeated transient errors", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const widget = new WidgetErrorBoundary({ label: "Availability", children: <span>healthy</span> });
    vi.spyOn(widget, "setState").mockImplementation((next: any) => {
      const patch = typeof next === "function" ? next(widget.state, widget.props) : next;
      widget.state = { ...widget.state, ...patch };
    });
    widget.componentDidCatch(new Error("Permission denied"));
    expect(vi.getTimerCount()).toBe(0);
    for (const delay of [60_000, 120_000, 240_000]) {
      widget.state = { error: new Error("unavailable") };
      widget.componentDidCatch(widget.state.error!);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(delay);
      expect(widget.state.error).toBeNull();
    }
    widget.state = { error: new Error("unavailable") };
    widget.componentDidCatch(widget.state.error!);
    expect(vi.getTimerCount()).toBe(0);
    widget.componentWillUnmount();
  });
});
