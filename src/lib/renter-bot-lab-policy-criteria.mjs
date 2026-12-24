/** Exact identities of the approved isolated Lab policy records. */
export const LAB_POLICY_RULES = [
  { category: "communication", name: "Arrival Reminder" },
  { category: "communication", name: "Location Handling" },
  { category: "pricing", name: "Travel Distance Discount" },
  { category: "pricing", name: "Travel Discount Proactive" },
];
export const LAB_POLICY_MEMORIES = [
  { scope: "operational", title: "DANIEL RULE 7 — Discounts" },
  { scope: "operational", title: "Edge: Fake Location Handling" },
  { scope: "faq", title: "FAQ: Pickup Process" },
  { scope: "template", title: "Template: DB Cinema Welcome Text" },
  { scope: "template", title: "Template: DB Cinema Booking Confirmed Text" },
  { scope: "template", title: "Template: Leo Adams Welcome Text" },
  { scope: "template", title: "Template: Leo Adams Booking Confirmed Text" },
  { scope: "template", title: "Template: DB Cinema Travel Discount" },
  { scope: "template", title: "Template: DB Cinema Arrival Reminder" },
];
/** Check identities and activation only: owner-edited contents stay private and unchanged. */
export function assertLabPolicyRecords(rules, memories) {
  if (!Array.isArray(rules) || !Array.isArray(memories)) throw Error("Invalid Lab policy verification response");
  if (LAB_POLICY_RULES.some(seed => { const matches = rules.filter(row => row.category === seed.category && row.rule_kind === seed.name && !row.account_id); return matches.length !== 1 || !matches[0].enabled; })) throw Error("A required Lab policy rule is missing, duplicated or disabled; review it before release");
  if (LAB_POLICY_MEMORIES.some(seed => memories.filter(row => row.scope === seed.scope && row.title === seed.title).length !== 1)) throw Error("A required Lab policy memory is missing or duplicated; review it before release");
}
