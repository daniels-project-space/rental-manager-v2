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
});
