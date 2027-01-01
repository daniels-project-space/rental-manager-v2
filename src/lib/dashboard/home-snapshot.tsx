"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useConvex } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { useAccount } from "@/lib/account-context";
import { useReportingMonth } from "@/lib/dashboard/use-reporting-month";
import { clearOnceQueryCache, refreshOnceQueries } from "./use-once-query";
import { startDashboardRefresh } from "./query-lifecycle";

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
  error: boolean;
  refresh: () => void;
};

const HomeContext = createContext<HomeState>({ data: undefined, error: false, refresh: () => {} });

export function DashboardHomeProvider({ children }: { children: ReactNode }) {
  const convex = useConvex();
  const { activeAccountSlug } = useAccount();
  const month = useReportingMonth();
  const scope = JSON.stringify([activeAccountSlug, month]);
  const [state, setState] = useState<{ scope: string; data?: HomeSnapshot; error: boolean }>({ scope, error: false });
  const [generation, setGeneration] = useState(0);

  useEffect(() => () => clearOnceQueryCache(), []);

  useEffect(() => {
    setState(previous => previous.scope === scope ? { ...previous, error: false } : { scope, error: false });
    return startDashboardRefresh(
      () => convex.query(api.dashboard_home.getHome, { accountSlug: activeAccountSlug, month }),
      value => {
        setState({ scope, data: value as HomeSnapshot, error: false });
      },
      error => {
        console.error("Dashboard statistics refresh failed", error);
        setState(previous => previous.scope === scope ? { ...previous, error: true } : { scope, error: true });
      },
      () => setGeneration(n => n + 1),
    );
  }, [convex, activeAccountSlug, month, scope, generation]);

  const refresh = () => {
    refreshOnceQueries();
    setGeneration((n) => n + 1);
  };

  const current = state.scope === scope ? state : { scope, data: undefined, error: false };
  return <HomeContext.Provider value={{ data: current.data, error: current.error, refresh }}>{children}</HomeContext.Provider>;
}

export function useDashboardHome(): HomeState {
  return useContext(HomeContext);
}
