import { describe, expect, it, vi } from "vitest";
import { createHandoffVisibilityStore, handoffQueryArgs } from "./handoff-visibility";

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  setVisibility(value: DocumentVisibilityState) {
    this.visibilityState = value;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function fixture(initial = "2027-01-01T12:00:10.000Z") {
  let time = Date.parse(initial);
  let token = -100;
  const document = new FakeDocument();
  const window = new EventTarget();
  const store = createHandoffVisibilityStore(
    document as unknown as Document,
    window as unknown as Window,
    () => time,
    () => token--,
  );
  const changed = vi.fn();
  const unsubscribe = store.subscribe(changed);
  return { document, window, store, changed, unsubscribe, time: () => time, setTime: (value: number) => { time = value; } };
}

describe("handoff visibility and query lifecycle", () => {
  it("skips hidden tabs and uses a fresh key immediately on return, even in the same minute", () => {
    const f = fixture();
    const original = handoffQueryArgs(f.time(), f.store.getSnapshot());
    expect(original).not.toBe("skip");
    f.document.setVisibility("hidden");
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).toBe("skip");
    f.setTime(f.time() + 5_000);
    f.document.setVisibility("visible");
    const resumed = f.store.getSnapshot();
    expect(resumed.resumedAt).toBe(f.time());
    expect(handoffQueryArgs(f.time() - 5_000, resumed)).not.toEqual(original);
    expect(f.changed).toHaveBeenCalledTimes(2);
    f.unsubscribe();
  });

  it("refreshes the key on browser reconnect only while visible", () => {
    const f = fixture();
    const original = handoffQueryArgs(f.time(), f.store.getSnapshot());
    f.window.dispatchEvent(new Event("online"));
    const reconnected = handoffQueryArgs(f.time(), f.store.getSnapshot());
    expect(reconnected).not.toEqual(original);
    f.document.setVisibility("hidden");
    const revision = f.store.getSnapshot().revision;
    f.window.dispatchEvent(new Event("online"));
    expect(f.store.getSnapshot().revision).toBe(revision);
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).toBe("skip");
    f.document.setVisibility("visible");
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).not.toEqual(reconnected);
    f.unsubscribe();
  });

  it("uses fresh mount and resume keys, then returns to the shared minute key", () => {
    const f = fixture();
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).toEqual({ _tick: -100 });
    f.document.setVisibility("hidden");
    f.document.setVisibility("visible");
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).toEqual({ _tick: -101 });
    const nextMinute = Math.floor(f.time() / 60_000) * 60_000 + 60_000;
    expect(handoffQueryArgs(nextMinute, f.store.getSnapshot())).toEqual({ _tick: nextMinute / 60_000 });
    f.unsubscribe();
  });

  it("uses the supplied current time after the system clock moves backwards", () => {
    const f = fixture();
    const earlier = f.time() - 3_600_000;
    expect(handoffQueryArgs(earlier, f.store.getSnapshot())).toEqual({ _tick: Math.floor(earlier / 60_000) });
    f.unsubscribe();
  });

  it("keeps a stable key within a visible minute and advances across a minute or DST boundary", () => {
    const f = fixture("2026-03-29T00:59:10.000Z");
    const before = handoffQueryArgs(f.time(), f.store.getSnapshot());
    f.setTime(f.time() + 30_000);
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).toEqual(before);
    f.setTime(f.time() + 30_000);
    expect(handoffQueryArgs(f.time(), f.store.getSnapshot())).not.toEqual(before);
    f.unsubscribe();
  });

  it("detects a visibility change between render and subscription and removes listeners on unmount", () => {
    const doc = new FakeDocument();
    const win = new EventTarget();
    const store = createHandoffVisibilityStore(doc as unknown as Document, win as unknown as Window, () => 1_000);
    doc.visibilityState = "hidden";
    const changed = vi.fn();
    const unsubscribe = store.subscribe(changed);
    expect(handoffQueryArgs(1_000, store.getSnapshot())).toBe("skip");
    expect(changed).toHaveBeenCalledTimes(1);
    unsubscribe();
    doc.setVisibility("visible");
    win.dispatchEvent(new Event("online"));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().visible).toBe(false);
  });
});
