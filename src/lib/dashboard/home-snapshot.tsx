"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useConvex } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { useAccount } from "@/lib/account-context";
import { useReportingMonth } from "@/lib/dashboard/use-reporting-month";
import { clearOnceQueryCache, refreshOnceQueries } from "./use-once-query";
import { startDashboardRefresh } from "./query-lifecycle";
import { dashboardRetryDelay } from "./retry-policy";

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
  retrying: boolean;
  refresh: () => void;
};

const HomeContext = createContext<HomeState>({ data: undefined, error: false, retrying: false, refresh: () => {} });

export function DashboardHomeProvider({ children }: { children: ReactNode }) {
  const convex = useConvex();
  const { activeAccountSlug } = useAccount();
  const month = useReportingMonth();
  const scope = JSON.stringify([activeAccountSlug, month]);
  const [state, setState] = useState<{ scope: string; data?: HomeSnapshot; error: boolean; retrying: boolean }>({ scope, error: false, retrying: false });
  const [generation, setGeneration] = useState(0);
  const retries = useRef({ scope, attempts: 0 });

  useEffect(() => () => clearOnceQueryCache(), []);

  useEffect(() => {
    if (retries.current.scope !== scope) retries.current = { scope, attempts: 0 };
    const attempt = retries.current.attempts;
    setState(previous => previous.scope === scope ? { ...previous, retrying: previous.error } : { scope, error: false, retrying: false });
    return startDashboardRefresh(
      () => convex.query(api.dashboard_home.getHome, { accountSlug: activeAccountSlug, month }),
      value => {
        retries.current = { scope, attempts: 0 };
        setState({ scope, data: value as HomeSnapshot, error: false, retrying: false });
      },
      error => {
        console.error("Dashboard statistics refresh failed", error);
        retries.current = { scope, attempts: attempt + 1 };
        const retrying = dashboardRetryDelay(error, attempt) !== null;
        setState(previous => previous.scope === scope ? { ...previous, error: true, retrying } : { scope, error: true, retrying });
      },
      () => setGeneration(n => n + 1),
      attempt,
    );
  }, [convex, activeAccountSlug, month, scope, generation]);

  const refresh = () => {
    retries.current = { scope, attempts: 0 };
    refreshOnceQueries();
    setGeneration((n) => n + 1);
  };

  const current = state.scope === scope ? state : { scope, data: undefined, error: false, retrying: false };
  return <HomeContext.Provider value={{ data: current.data, error: current.error, retrying: current.retrying, refresh }}>{children}</HomeContext.Provider>;
}

export function useDashboardHome(): HomeState {
  return useContext(HomeContext);
}
