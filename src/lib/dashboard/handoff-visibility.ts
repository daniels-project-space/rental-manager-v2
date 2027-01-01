"use client";

import { useMemo, useSyncExternalStore } from "react";

export type HandoffVisibility = Readonly<{
  visible: boolean;
  revision: number;
  resumedAt: number;
  freshTick: number | null;
}>;

type VisibilityDocument = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
type OnlineWindow = Pick<Window, "addEventListener" | "removeEventListener">;

const SERVER_SNAPSHOT: HandoffVisibility = { visible: true, revision: 0, resumedAt: 0, freshTick: null };

/** Use a negative safe integer, distinct from ordinary positive minute keys. */
function newFreshTick(): number {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const values = globalThis.crypto.getRandomValues(new Uint32Array(2));
    return -Math.max(1, (values[0] & 0x1f_ffff) * 0x1_0000_0000 + values[1]);
  }
  return -Math.max(1, Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
}

/**
 * One instance belongs to one mounted Quick Reply widget. While the document
 * is hidden, the handoff rail has no visible consumer. Push reminders and
 * notification deep links are handled independently of this store.
 */
export function createHandoffVisibilityStore(
  doc: VisibilityDocument | undefined,
  win: OnlineWindow | undefined,
  now: () => number = Date.now,
  freshTick: () => number = newFreshTick,
) {
  const initiallyVisible = doc ? doc.visibilityState === "visible" : true;
  let state: HandoffVisibility = {
    visible: initiallyVisible,
    revision: doc && initiallyVisible ? 1 : 0,
    resumedAt: doc && initiallyVisible ? now() : 0,
    freshTick: doc && initiallyVisible ? freshTick() : null,
  };
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const syncVisibility = () => {
    const visible = doc ? doc.visibilityState === "visible" : true;
    if (visible === state.visible) return;
    state = visible
      ? { visible, revision: state.revision + 1, resumedAt: now(), freshTick: freshTick() }
      : { ...state, visible };
    notify();
  };
  const onOnline = () => {
    if (!state.visible) return;
    state = { ...state, revision: state.revision + 1, resumedAt: now(), freshTick: freshTick() };
    notify();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      doc?.addEventListener("visibilitychange", syncVisibility);
      win?.addEventListener("online", onOnline);
      // Visibility may change between render and subscription.
      syncVisibility();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        doc?.removeEventListener("visibilitychange", syncVisibility);
        win?.removeEventListener("online", onOnline);
      }
    };
  };
  return { subscribe, getSnapshot: () => state, getServerSnapshot: () => SERVER_SNAPSHOT };
}

/** A new key on resume/online prevents reuse of an old same-minute result. */
export function handoffQueryArgs(now: number, visibility: HandoffVisibility): { _tick: number } | "skip" {
  if (!visibility.visible) return "skip";
  const minute = Math.floor(now / 60_000);
  const resumedMinute = Math.floor(visibility.resumedAt / 60_000);
  return { _tick: visibility.freshTick !== null && minute === resumedMinute ? visibility.freshTick : minute };
}

export function useHandoffVisibility(): HandoffVisibility {
  const store = useMemo(() => createHandoffVisibilityStore(
    typeof document === "undefined" ? undefined : document,
    typeof window === "undefined" ? undefined : window,
  ), []);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}
