"use client";

import { useConvex } from "convex/react";
import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { useCallback, useEffect, useMemo, useState } from "react";
import { stableQueryArgsKey } from "./use-stable-query";
import { scheduleVisibleRefresh, startDashboardQuery } from "./query-lifecycle";

const TTL_MS = 10 * 60 * 1000;
type Entry = { at: number; value: unknown };
let caches = new WeakMap<object, Map<string, Entry>>();
const listeners = new Set<() => void>();

function clientCache(client: object): Map<string, Entry> {
  let cache = caches.get(client);
  if (!cache) { cache = new Map(); caches.set(client, cache); }
  return cache;
}

export function dashboardQueryKey(query: FunctionReference<"query">, args: unknown): string {
  return `${getFunctionName(query)}:${stableQueryArgsKey(args)}`;
}

/** Drop cached one-shot dashboard reads so the next render refetches. */
export function refreshOnceQueries(): void {
  caches = new WeakMap();
  for (const listener of listeners) listener();
}

/** Clear private cached data when the dashboard session unmounts. */
export function clearOnceQueryCache(): void {
  caches = new WeakMap();
}

/** One-shot Convex read, scoped to the client, query and arguments. */
export function useOnceQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): FunctionReturnType<Query> | undefined {
  const convex = useConvex();
  const skipped = args === "skip";
  const name = getFunctionName(query);
  const key = skipped ? "skip" : dashboardQueryKey(query, args);
  // Generated Convex references and argument objects can be recreated each render.
  const stableQuery = useMemo(() => makeFunctionReference<"query">(name) as Query, [name]);
  const stableArgs = useMemo(() => args, [key]);
  const cached = !skipped ? clientCache(convex).get(key) : undefined;
  const fresh = cached && Date.now() - cached.at < TTL_MS ? cached.value : undefined;
  const [state, setState] = useState<{ client: object; key: string; value?: FunctionReturnType<Query>; error?: Error }>({
    client: convex, key, value: fresh as FunctionReturnType<Query> | undefined,
  });
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const bump = () => setGeneration(n => n + 1);
    listeners.add(bump);
    return () => { listeners.delete(bump); };
  }, []);

  useEffect(() => {
    if (skipped) return;
    const cache = clientCache(convex);
    let cancelRefresh: (() => void) | undefined;
    const scheduleRefresh = (at: number) => {
      cancelRefresh = scheduleVisibleRefresh(() => setGeneration(n => n + 1), Math.max(1, TTL_MS - (Date.now() - at)));
    };
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      setState({ client: convex, key, value: hit.value as FunctionReturnType<Query> });
      scheduleRefresh(hit.at);
      return () => { cancelRefresh?.(); };
    }
    setState({ client: convex, key });
    const cancel = startDashboardQuery(
      () => convex.query(stableQuery, stableArgs as FunctionArgs<Query>),
      value => {
        const at = Date.now();
        cache.set(key, { at, value });
        setState({ client: convex, key, value });
        scheduleRefresh(at);
      },
      error => setState({ client: convex, key, error }),
    );
    return () => { cancel(); cancelRefresh?.(); };
  }, [convex, stableQuery, stableArgs, key, skipped, generation]);

  if (skipped) return undefined;
  if (state.client === convex && state.key === key) {
    if (state.error) throw state.error;
    return state.value;
  }
  return fresh as FunctionReturnType<Query> | undefined;
}

export function useRefreshOnceQueries(): () => void {
  return useCallback(() => refreshOnceQueries(), []);
}
