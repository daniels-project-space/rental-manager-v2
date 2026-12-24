/**
 * Renter-bot Phase 1 seeding mutations.
 *
 * Usage:
 *   npx convex run renter_bot_seed:seedAll
 *
 * Idempotent: each entry is upserted by (category, name) for rules,
 * (scope, title) for memories. Re-running won't duplicate.
 *
 * READ-ONLY guarantee: this file ONLY writes to the `rules` and
 * `memories` tables. Never touches reservations / hygglo_messages /
 * any Hygglo write API.
 */
import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { RENTER_BOT_RULES_V1 } from "./seed/renter_bot_rules";
import { RENTER_BOT_MEMORIES_V1 } from "./seed/renter_bot_memories";
import { LAB_POLICY_RULES, LAB_POLICY_MEMORIES, assertLabPolicyRecords } from "../src/lib/renter-bot-lab-policy-criteria.mjs";

const LOCATION_RULE_KINDS = new Set(LAB_POLICY_RULES.map(row => row.name));
const LOCATION_MEMORY_TITLES = new Set(LAB_POLICY_MEMORIES.map(row => row.title));

/** Fail a Lab release if required policy records are missing; never rewrite them. */
export const verifyLabLocationPolicy = internalQuery({
  args: {},
  handler: async (ctx) => {
    if (process.env.RENTER_BOT_LAB_SCENARIO_SEEDING !== "enabled") throw Error("Policy verification is available only on the isolated Lab backend");
    const expectedRules = RENTER_BOT_RULES_V1.filter(row => LOCATION_RULE_KINDS.has(row.name));
    const expectedMemories = RENTER_BOT_MEMORIES_V1.filter(row => LOCATION_MEMORY_TITLES.has(row.title));
    if (expectedRules.length !== LOCATION_RULE_KINDS.size || expectedMemories.length !== LOCATION_MEMORY_TITLES.size ||
        LAB_POLICY_RULES.some(seed => !expectedRules.some(row => row.category === seed.category && row.name === seed.name)) ||
        LAB_POLICY_MEMORIES.some(seed => !expectedMemories.some(row => row.scope === seed.scope && row.title === seed.title))) throw Error("The approved Lab policy catalogue is incomplete or ambiguous");
    const categories = [...new Set(LAB_POLICY_RULES.map(row => row.category))];
    const scopes = [...new Set(LAB_POLICY_MEMORIES.map(row => row.scope))];
    const ruleGroups = await Promise.all(categories.map(category => ctx.db.query("rules").withIndex("by_category", q => q.eq("category", category)).take(1001)));
    const memoryGroups = await Promise.all(scopes.map(scope => ctx.db.query("memories").withIndex("by_scope", q => q.eq("scope", scope)).take(1001)));
    if (ruleGroups.some(rows => rows.length > 1000) || memoryGroups.some(rows => rows.length > 1000)) throw Error("Lab policy verification exceeded its safe read bound");
    const rules = ruleGroups.flat(), memories = memoryGroups.flat();
    assertLabPolicyRecords(rules, memories);
    return { ready: true, requiredRules: expectedRules.length, requiredMemories: expectedMemories.length };
  },
});

export const seedRules = internalMutation({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { dryRun }): Promise<{
    inserted: number;
    updated: number;
    total: number;
  }> => {
    const now = Date.now();
    let inserted = 0;
    let updated = 0;

    // Pre-fetch all existing rules from V1-port source for fast dedup.
    const existingRows = await ctx.db
      .query("rules")
      .withIndex("by_category")
      .collect();
    const existingByKey = new Map<string, (typeof existingRows)[number]>();
    for (const r of existingRows) {
      if (r.source !== "v1-port") continue;
      existingByKey.set(`${r.category}::${r.rule_kind}`, r);
    }

    for (const seed of RENTER_BOT_RULES_V1) {
      const key = `${seed.category}::${seed.name}`;
      const existing = existingByKey.get(key);
      if (existing) {
        if (dryRun) {
          updated += 1;
          continue;
        }
        await ctx.db.patch(existing._id, {
          rule_body: seed.body,
          priority: seed.priority,
          enabled: true,
        });
        updated += 1;
        continue;
      }
      if (dryRun) {
        inserted += 1;
        continue;
      }
      await ctx.db.insert("rules", {
        rule_kind: seed.name,
        rule_body: seed.body,
        category: seed.category,
        priority: seed.priority,
        enabled: true,
        source: "v1-port",
        created_at: now,
      });
      inserted += 1;
    }

    if (!dryRun) {
      await ctx.db.insert("audit_log", {
        table_name: "rules",
        actor: "renter-bot-seed",
        op: "insert",
        count: inserted,
        source_file: "convex/renter_bot_seed.ts:seedRules",
        note: `V1 port: inserted=${inserted} updated=${updated}`,
        ts: now,
      });
    }
    return { inserted, updated, total: RENTER_BOT_RULES_V1.length };
  },
});

export const seedMemories = internalMutation({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { dryRun }): Promise<{
    inserted: number;
    updated: number;
    total: number;
  }> => {
    const now = Date.now();
    let inserted = 0;
    let updated = 0;

    const existingRows = await ctx.db.query("memories").collect();
    const existingByKey = new Map<string, (typeof existingRows)[number]>();
    for (const m of existingRows) {
      if (m.source !== "v1-port") continue;
      if (!m.title) continue;
      existingByKey.set(`${m.scope}::${m.title}`, m);
    }

    for (const seed of RENTER_BOT_MEMORIES_V1) {
      const key = `${seed.scope}::${seed.title}`;
      const existing = existingByKey.get(key);
      if (existing) {
        if (dryRun) {
          updated += 1;
          continue;
        }
        await ctx.db.patch(existing._id, {
          content: seed.content,
          tags: seed.tags,
          priority: seed.priority,
          updated_at: now,
        });
        updated += 1;
        continue;
      }
      if (dryRun) {
        inserted += 1;
        continue;
      }
      await ctx.db.insert("memories", {
        scope: seed.scope,
        title: seed.title,
        content: seed.content,
        tags: seed.tags,
        priority: seed.priority,
        source: "v1-port",
        created_at: now,
      });
      inserted += 1;
    }

    if (!dryRun) {
      await ctx.db.insert("audit_log", {
        table_name: "memories",
        actor: "renter-bot-seed",
        op: "insert",
        count: inserted,
        source_file: "convex/renter_bot_seed.ts:seedMemories",
        note: `V1 port: inserted=${inserted} updated=${updated}`,
        ts: now,
      });
    }
    return { inserted, updated, total: RENTER_BOT_MEMORIES_V1.length };
  },
});

/**
 * Convenience entrypoint — runs both seeders inline (Convex's cross-file
 * runMutation typing didn't survive typegen, so the two seeders re-do
 * the work directly here instead).
 */
export const seedAll = internalMutation({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { dryRun }): Promise<{
    rules: { inserted: number; updated: number; total: number };
    memories: { inserted: number; updated: number; total: number };
  }> => {
    const now = Date.now();

    // ── Rules ──
    let rulesInserted = 0;
    let rulesUpdated = 0;
    const existingRules = await ctx.db
      .query("rules")
      .withIndex("by_category")
      .collect();
    const ruleIdx = new Map<string, (typeof existingRules)[number]>();
    for (const r of existingRules) {
      if (r.source !== "v1-port") continue;
      ruleIdx.set(`${r.category}::${r.rule_kind}`, r);
    }
    for (const seed of RENTER_BOT_RULES_V1) {
      const existing = ruleIdx.get(`${seed.category}::${seed.name}`);
      if (existing) {
        if (!dryRun) {
          await ctx.db.patch(existing._id, {
            rule_body: seed.body,
            priority: seed.priority,
            enabled: true,
          });
        }
        rulesUpdated += 1;
        continue;
      }
      if (!dryRun) {
        await ctx.db.insert("rules", {
          rule_kind: seed.name,
          rule_body: seed.body,
          category: seed.category,
          priority: seed.priority,
          enabled: true,
          source: "v1-port",
          created_at: now,
        });
      }
      rulesInserted += 1;
    }

    // ── Memories ──
    let memsInserted = 0;
    let memsUpdated = 0;
    const existingMems = await ctx.db.query("memories").collect();
    const memIdx = new Map<string, (typeof existingMems)[number]>();
    for (const m of existingMems) {
      if (m.source !== "v1-port") continue;
      if (!m.title) continue;
      memIdx.set(`${m.scope}::${m.title}`, m);
    }
    for (const seed of RENTER_BOT_MEMORIES_V1) {
      const existing = memIdx.get(`${seed.scope}::${seed.title}`);
      if (existing) {
        if (!dryRun) {
          await ctx.db.patch(existing._id, {
            content: seed.content,
            tags: seed.tags,
            priority: seed.priority,
            updated_at: now,
          });
        }
        memsUpdated += 1;
        continue;
      }
      if (!dryRun) {
        await ctx.db.insert("memories", {
          scope: seed.scope,
          title: seed.title,
          content: seed.content,
          tags: seed.tags,
          priority: seed.priority,
          source: "v1-port",
          created_at: now,
        });
      }
      memsInserted += 1;
    }

    if (!dryRun) {
      await ctx.db.insert("audit_log", {
        table_name: "rules+memories",
        actor: "renter-bot-seed",
        op: "insert",
        count: rulesInserted + memsInserted,
        source_file: "convex/renter_bot_seed.ts:seedAll",
        note: `rules ins=${rulesInserted} upd=${rulesUpdated}; memories ins=${memsInserted} upd=${memsUpdated}`,
        ts: now,
      });
    }

    return {
      rules: { inserted: rulesInserted, updated: rulesUpdated, total: RENTER_BOT_RULES_V1.length },
      memories: { inserted: memsInserted, updated: memsUpdated, total: RENTER_BOT_MEMORIES_V1.length },
    };
  },
});

/**
 * Reconcile location policy across legacy-imported knowledge rows in the
 * isolated Lab. Earlier seedAll runs only updated `v1-port` rows, leaving
 * same-title imported memories active beside the corrected copies.
 */
export const migrateLabLocationPolicy = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (process.env.RENTER_BOT_LAB_SCENARIO_SEEDING !== "enabled") {
      throw new Error("Location-policy migration is available only on the isolated Renter Bot Lab backend");
    }

    const now = Date.now();
    let rulesUpdated = 0;
    let memoriesUpdated = 0;
    let duplicateSeedMemoriesRemoved = 0;

    const rules = await ctx.db.query("rules").collect();
    for (const seed of RENTER_BOT_RULES_V1.filter((row) => LOCATION_RULE_KINDS.has(row.name))) {
      const matches = rules.filter((row) => row.category === seed.category && row.rule_kind === seed.name && !row.account_id);
      if (matches.length) {
        for (const row of matches) {
          await ctx.db.patch(row._id, { rule_body: seed.body, priority: seed.priority, enabled: true });
          rulesUpdated += 1;
        }
      } else {
        await ctx.db.insert("rules", {
          rule_kind: seed.name,
          rule_body: seed.body,
          category: seed.category,
          priority: seed.priority,
          enabled: true,
          source: "v1-port",
          created_at: now,
        });
      }
    }

    const memories = await ctx.db.query("memories").collect();
    for (const seed of RENTER_BOT_MEMORIES_V1) {
      const matches = memories.filter((row) => row.scope === seed.scope && row.title === seed.title);
      const legacyMatches = matches.filter((row) => row.source !== "v1-port");
      if (LOCATION_MEMORY_TITLES.has(seed.title)) {
        if (matches.length) {
          for (const row of matches) {
            await ctx.db.patch(row._id, {
              content: seed.content,
              tags: seed.tags,
              priority: seed.priority,
              updated_at: now,
            });
            memoriesUpdated += 1;
          }
        } else {
          await ctx.db.insert("memories", {
            scope: seed.scope,
            title: seed.title,
            content: seed.content,
            tags: seed.tags,
            priority: seed.priority,
            source: "v1-port",
            created_at: now,
          });
        }
      }

      // Undo duplicate v1-port rows created when the legacy source guard in
      // seedAll missed an imported record with the same scope/title. Keep the
      // imported row; location titles above are reconciled to the owner rules.
      if (legacyMatches.length) {
        for (const row of matches.filter((match) => match.source === "v1-port")) {
          await ctx.db.delete(row._id);
          duplicateSeedMemoriesRemoved += 1;
        }
      }
    }

    return { rulesUpdated, memoriesUpdated, duplicateSeedMemoriesRemoved };
  },
});
