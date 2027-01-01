"use client";

import { useEffect, useRef, useState } from "react";
import { useConvexConnectionState, useQuery_experimental } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { filterImminentHandoffs, handoffLondonClock, type ImminentHandoff } from "../../../convex/lib/imminent_handoffs_pure";
import type { HandoffVisibility } from "./handoff-visibility";

type RequestKey = { token: number; revision: number; wall: number; monotonic: number };
const mono = () => typeof performance === "undefined" ? 0 : performance.now();
function randomToken(previous?: number): number {
  const values = new Uint32Array(2);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(values);
  else { values[0] = Math.floor(Math.random() * 0x100000000); values[1] = Math.floor(Math.random() * 0x100000000); }
  const result = (values[0] & 0x1fffff) * 0x100000000 + values[1];
  return result === previous ? (result + 1) % Number.MAX_SAFE_INTEGER : result;
}
export function isMissingHandoffWindow(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /could not find (?:public )?function/i.test(message) && /handoff_window[.:/]getImminentHandoffWindow/i.test(message);
}
/** An upper bound: server work began after this request key was issued. */
export function elapsedSinceRequest(key: Pick<RequestKey, "wall" | "monotonic">, wall: number, monotonic: number): number {
  if (wall < key.wall || monotonic < key.monotonic) return Infinity;
  return Math.max(wall - key.wall, monotonic - key.monotonic);
}
/** Legacy keys stay inside Convex's safe integer range, even at the largest token. */
export function legacyTick(token: number, wall: number): number {
  const minute = ((Math.floor(wall / 60_000) % 0x200000) + 0x200000) % 0x200000;
  return -((token % 0x100000000) * 0x200000 + minute);
}
export function isReactiveWindowUpdate(first: { token: number; serverNow: number } | null, token: number, serverNow: number): boolean {
  return first !== null && first.token === token && first.serverNow !== serverNow;
}
export function isTransientHandoffError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  if (/unauthori[sz]ed|forbidden|permission|authenticat|access denied|invalid argument|validation/i.test(message)) return false;
  return /network|offline|disconnect|socket|timed?\s*out|timeout|temporar(?:y|ily)|rate.?limit|\b429\b|\b5\d\d\b/i.test(message);
}
export function retryDelay(attempt: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.min(Math.max(0, attempt), 5));
}
export function windowIsCurrent(serverNow: number, deadline: number, elapsed: number): boolean {
  return Number.isFinite(serverNow) && Number.isFinite(deadline) && deadline > serverNow && serverNow + elapsed < deadline;
}

/** Query only at a server-provided boundary; stale or disconnected data fails closed. */
export function useHandoffWindow(visibility: HandoffVisibility, clock: number): { rows: ImminentHandoff[] | undefined; unavailable: boolean } {
  const connected = useConvexConnectionState().isWebSocketConnected;
  const [key, setKey] = useState<RequestKey | null>(null);
  const previousToken = useRef<number | undefined>(undefined);
  const retryAttempt = useRef(0);
  const clockObservation = useRef<{ token: number; wall: number; monotonic: number; uncertain: boolean } | null>(null);
  const offlineSeen = useRef(!connected);
  const firstResult = useRef<{ token: number; serverNow: number } | null>(null);
  if (!connected) offlineSeen.current = true;
  const needsReconnect = connected && offlineSeen.current;
  const issue = (revision: number) => {
    const token = randomToken(previousToken.current);
    previousToken.current = token;
    setKey({ token, revision, wall: Date.now(), monotonic: mono() });
  };
  useEffect(() => {
    if (!visibility.visible || !connected) return;
    if (needsReconnect) offlineSeen.current = false;
    retryAttempt.current = 0;
    issue(visibility.revision);
  }, [visibility.visible, visibility.revision, connected]);
  const enabled = visibility.visible && connected && !needsReconnect && key?.revision === visibility.revision;
  const result = useQuery_experimental({ query: api.handoff_window.getImminentHandoffWindow, args: enabled && key ? { refreshToken: key.token } : "skip" });
  const missing = result.status === "error" && isMissingHandoffWindow(result.error);
  const legacy = useQuery_experimental({ query: api.replyInbox.getImminentHandoffs, args: enabled && missing && key ? { _tick: legacyTick(key.token, clock) } : "skip" });
  const data = result.status === "success" ? result.data : undefined;
  const reactiveUpdate = !!(enabled && key && data && isReactiveWindowUpdate(firstResult.current, key.token, data.serverNow));
  if (enabled && key && data && firstResult.current?.token !== key.token) firstResult.current = { token: key.token, serverNow: data.serverNow };
  useEffect(() => {
    // Reactive results have no known request start. Requery with a fresh token,
    // so elapsed time is measured from an actual request rather than double-counted.
    if (enabled && key && reactiveUpdate) issue(visibility.revision);
  }, [enabled, key, reactiveUpdate, visibility.revision]);
  const wall = Date.now();
  const monotonic = mono();
  if (key && clockObservation.current?.token !== key.token) clockObservation.current = { token: key.token, wall, monotonic, uncertain: false };
  if (key && clockObservation.current?.token === key.token) {
    const previous = clockObservation.current;
    clockObservation.current = { token: key.token, wall, monotonic, uncertain: previous.uncertain || wall < previous.wall || monotonic < previous.monotonic };
  }
  const elapsed = key && !clockObservation.current?.uncertain ? elapsedSinceRequest(key, wall, monotonic) : Infinity;
  const deadline = data ? Math.min(data.nextRequeryAt, data.serverNow + 15 * 60_000) : 0;
  const current = !!data && windowIsCurrent(data.serverNow, deadline, elapsed + 250);
  const queryError = missing ? (legacy.status === "error" ? legacy.error : undefined) : (result.status === "error" ? result.error : undefined);
  const queryErrorMessage = queryError instanceof Error ? queryError.message : "";
  useEffect(() => {
    if (!enabled || !key || reactiveUpdate) return;
    const expired = !!data && (!current || deadline - data.serverNow - elapsedSinceRequest(key, Date.now(), mono()) <= 250);
    if (expired || (queryError && isTransientHandoffError(queryError))) {
      const delay = retryDelay(retryAttempt.current++);
      const timer = setTimeout(() => issue(visibility.revision), delay);
      return () => clearTimeout(timer);
    }
    if (missing && legacy.status === "success") { retryAttempt.current = 0; return; }
    if (!data || !current) return;
    retryAttempt.current = 0;
    const remaining = deadline - data.serverNow - elapsedSinceRequest(key, Date.now(), mono()) - 250;
    const timer = setTimeout(() => issue(visibility.revision), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [enabled, key, data?.serverNow, deadline, reactiveUpdate, visibility.revision, current, missing, result.status, legacy.status, queryErrorMessage]);
  if (!visibility.visible) return { rows: undefined, unavailable: false };
  if (!enabled) return { rows: undefined, unavailable: true };
  if (missing) return { rows: legacy.status === "success" ? legacy.data as ImminentHandoff[] : undefined, unavailable: legacy.status !== "success" };
  if (!data || !current || reactiveUpdate) return { rows: undefined, unavailable: true };
  const london = handoffLondonClock(data.serverNow + elapsed);
  return { rows: filterImminentHandoffs(data.rows, london.date, london.time), unavailable: false };
}
