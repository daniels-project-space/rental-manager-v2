#!/usr/bin/env node
// Targeted verification for the website-rental truth fixes in Rental Manager:
// per-item calendar photos, paid pending-hold amends, and per-booking sync isolation.
import { spawnSync } from "node:child_process";
const files = ["convex/calendar.website-windows.test.ts", "convex/dbcinema_shared_stock.test.ts", "convex/sync_dbcinema_web.test.ts"];
const pattern = "cross-backend truth fix|website mirror item photos|paid pending-verification hold amends|advances the same paid stock hold";
const run = spawnSync("npx", ["vitest", "run", ...files, "-t", pattern, "--reporter=verbose"], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
process.stdout.write(run.stdout);
const passed = Number(/Tests\s+(\d+) passed/.exec(run.stdout)?.[1] ?? 0);
if (run.status !== 0 || passed < 7) { console.error(`FAIL: vitest exit ${run.status}, ${passed} targeted tests passed (need >= 7)`); process.exit(1); }
console.log(`PASS: ${passed} targeted truth-fix tests`);
