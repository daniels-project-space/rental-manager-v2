import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyLabLocationPolicy } from "./renter_bot_seed";
import { RENTER_BOT_RULES_V1 } from "./seed/renter_bot_rules";
import { RENTER_BOT_MEMORIES_V1 } from "./seed/renter_bot_memories";

const ruleKinds = new Set(["Arrival Reminder", "Location Handling", "Travel Distance Discount", "Travel Discount Proactive"]);
const memoryTitles = new Set(["DANIEL RULE 7 — Discounts", "Edge: Fake Location Handling", "FAQ: Pickup Process", "Template: DB Cinema Welcome Text", "Template: DB Cinema Booking Confirmed Text", "Template: Leo Adams Welcome Text", "Template: Leo Adams Booking Confirmed Text", "Template: DB Cinema Travel Discount", "Template: DB Cinema Arrival Reminder"]);
function fixture() {
  const rules = RENTER_BOT_RULES_V1.filter(row => ruleKinds.has(row.name)).map(row => ({ category: row.category, rule_kind: row.name, enabled: true, rule_body: "owner-customized" }));
  const memories = RENTER_BOT_MEMORIES_V1.filter(row => memoryTitles.has(row.title)).map(row => ({ scope: row.scope, title: row.title, content: "owner-customized" }));
  const writes = vi.fn();
  const db = { insert: writes, patch: writes, delete: writes, query(table: "rules" | "memories") {
    let field = "", value: unknown;
    return { withIndex(_name: string, callback: (q: { eq: (key: string, value: unknown) => void }) => void) {
      callback({ eq: (key, selected) => { field = key; value = selected; } });
      return { take: async (count: number) => (table === "rules" ? rules : memories).filter(row => (row as Record<string, unknown>)[field] === value).slice(0, count) };
    } };
  } };
  return { rules, memories, writes, run: () => (verifyLabLocationPolicy as any)._handler({ db }, {}) };
}
afterEach(() => vi.unstubAllEnvs());
describe("isolated Lab policy release verification", () => {
  it("verifies required records without modifying owner-customized content", async () => {
    vi.stubEnv("RENTER_BOT_LAB_SCENARIO_SEEDING", "enabled");
    const f = fixture(), before = structuredClone({ rules: f.rules, memories: f.memories });
    expect(await f.run()).toEqual({ ready: true, requiredRules: 4, requiredMemories: 9 });
    expect({ rules: f.rules, memories: f.memories }).toEqual(before);
    expect(f.writes).not.toHaveBeenCalled();
  });
  it("fails closed if a required rule is disabled or a memory is missing", async () => {
    vi.stubEnv("RENTER_BOT_LAB_SCENARIO_SEEDING", "enabled");
    const f = fixture(); f.rules[0].enabled = false;
    await expect(f.run()).rejects.toThrow(/missing, duplicated or disabled/);
    f.rules[0].enabled = true; f.memories.pop();
    await expect(f.run()).rejects.toThrow(/memory is missing or duplicated/);
    expect(f.writes).not.toHaveBeenCalled();
  });
  it("rejects duplicate policy rows without deleting either copy", async () => {
    vi.stubEnv("RENTER_BOT_LAB_SCENARIO_SEEDING", "enabled");
    const f = fixture(); f.memories.push({ ...f.memories[0] });
    await expect(f.run()).rejects.toThrow(/memory is missing or duplicated/);
    expect(f.memories).toHaveLength(10);
    expect(f.writes).not.toHaveBeenCalled();
  });
  it("refuses an oversized scope and non-Lab environments", async () => {
    vi.stubEnv("RENTER_BOT_LAB_SCENARIO_SEEDING", "enabled");
    const f = fixture(); for (let i=0; i<1001; i++) f.rules.push({ ...f.rules[0] });
    await expect(f.run()).rejects.toThrow(/safe read bound/);
    vi.stubEnv("RENTER_BOT_LAB_SCENARIO_SEEDING", "false");
    await expect(f.run()).rejects.toThrow(/isolated Lab/);
    expect(f.writes).not.toHaveBeenCalled();
  });
});
