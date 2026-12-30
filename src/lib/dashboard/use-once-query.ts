"use client";

import { useConvex } from "convex/react";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { useCallback, useEffect, useState } from "react";
import { stableQueryArgsKey } from "./use-stable-query";

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: unknown }>();
const listeners = new Set<() => void>();

function cacheKey(query: FunctionReference<"query">, args: unknown): string {
  const reference = query as FunctionReference<"query"> & {
    _functionPath?: string;
    _path?: string;
    _name?: string;
  };
  const identity = reference._functionPath ?? reference._path ?? reference._name ?? "query";
  return `${String(identity)}:${stableQueryArgsKey(args)}`;
}

/** Drop cached one-shot dashboard reads so the next render refetches. */
export function refreshOnceQueries(): void {
  cache.clear();
  for (const listener of listeners) listener();
}

/**
 * One-shot Convex read with a 10-minute in-memory cache.
 * Slow dashboard panels use this so poller writes do not re-run ~45 subscriptions.
 */
export function useOnceQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
): FunctionReturnType<Query> | undefined {
  const convex = useConvex();
  const skipped = args === "skip";
  const key = skipped ? "skip" : cacheKey(query, args);
  const cached = !skipped ? cache.get(key) : undefined;
  const fresh = cached && Date.now() - cached.at < TTL_MS ? cached.value : undefined;
  const [data, setData] = useState<FunctionReturnType<Query> | undefined>(
    fresh as FunctionReturnType<Query> | undefined,
  );
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const bump = () => setGeneration((n) => n + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);

  useEffect(() => {
    if (skipped) {
      setData(undefined);
      return;
    }
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      setData(hit.value as FunctionReturnType<Query>);
      return;
    }
    let cancelled = false;
    void convex.query(query, args as FunctionArgs<Query>).then((value) => {
      cache.set(key, { at: Date.now(), value });
      if (!cancelled) setData(value);
    });
    return () => {
      cancelled = true;
    };
  }, [convex, query, key, skipped, generation, args]);

  return data;
}

export function useRefreshOnceQueries(): () => void {
  return useCallback(() => refreshOnceQueries(), []);
}
