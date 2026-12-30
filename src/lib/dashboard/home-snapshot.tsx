"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useConvex } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { useAccount } from "@/lib/account-context";
import { useReportingMonth } from "@/lib/dashboard/use-reporting-month";
import { refreshOnceQueries } from "./use-once-query";

type HomeSnapshot = {
  missedRevenue?: unknown;
  priceRecommendations?: unknown;
  sellRecommendations?: unknown;
  outOfStock?: unknown;
  lifetime?: unknown;
  earnings?: unknown;
  verificationLosses?: unknown;
  volumeByCategory?: unknown;
  missedByCategory?: unknown;
  generatedAt?: number;
};

type HomeState = {
  data: HomeSnapshot | undefined;
  refresh: () => void;
};

const HomeContext = createContext<HomeState>({ data: undefined, refresh: () => {} });
const TTL_MS = 10 * 60 * 1000;

export function DashboardHomeProvider({ children }: { children: ReactNode }) {
  const convex = useConvex();
  const { activeAccountSlug } = useAccount();
  const month = useReportingMonth();
  const [data, setData] = useState<HomeSnapshot | undefined>(undefined);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setData(undefined);
    void convex
      .query(api.dashboard_home.getHome, { accountSlug: activeAccountSlug, month })
      .then((value) => {
        if (!cancelled) setData(value as HomeSnapshot);
      });
    const timer = window.setTimeout(() => setGeneration((n) => n + 1), TTL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [convex, activeAccountSlug, month, generation]);

  const refresh = () => {
    refreshOnceQueries();
    setGeneration((n) => n + 1);
  };

  return <HomeContext.Provider value={{ data, refresh }}>{children}</HomeContext.Provider>;
}

export function useDashboardHome(): HomeState {
  return useContext(HomeContext);
}
