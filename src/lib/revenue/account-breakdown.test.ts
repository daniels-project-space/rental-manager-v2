import { describe, expect, it } from "vitest";
import { applyCurrentAccountRevenue, reportForMonth } from "./account-breakdown";
describe("current revenue chart refresh", () => {
  const by = { dbcinema: 250, dbcinema_web: 80, leo: 120, diogo: 30 };
  it("keeps the website's own series and preserves the aggregate", () => { const result = applyCurrentAccountRevenue(by, null); expect(result.dbcinemaOrganic).toBe(250); expect(result.dbcinemaWebOrganic).toBe(80); expect(Object.values(result).reduce((n, v) => n + v, 0)).toBe(480); });
  it("cannot inject other accounts into a filtered chart refresh", () => { expect(applyCurrentAccountRevenue(by, "dbcinema_web")).toEqual({ dbcinemaOrganic: 0, dbcinemaWebOrganic: 80, leoOrganic: 0, diogoOrganic: 0 }); expect(applyCurrentAccountRevenue(by, "dbcinema").dbcinemaWebOrganic).toBe(0); });
  it("uses the hourly figures only when the chart's month matches", () => {
    const october = { month: "2026-10", booked_by_account: { dbcinema_web: 5 }, projected: 25, target_gbp: 40 };
    expect(reportForMonth("2026-09", october)).toBeUndefined();
    expect(reportForMonth(undefined, october)).toBeUndefined();
    expect(reportForMonth("2026-10", { ...october, month: undefined })).toBeUndefined();
    expect(reportForMonth("2026-10", october)).toBe(october);
  });
});
