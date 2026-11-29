const RENTER_PRIVATE_VALUE_FIELDS = new Set([
  "replacementcostgbp",
  "targetreplacementcostgbp",
  "replacementvaluegbp",
  "targetreplacementvaluegbp",
  "replacementvaluecomparisons",
  "inventoryreplacementvalue",
  "inventoryreplacementvaluegbp",
]);

/** Remove owner-only asset-risk values before facts enter renter-facing model context. */
export function renterVisibleToolOutput<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => renterVisibleToolOutput(entry)) as unknown as T;
  }
  if (!value || typeof value !== "object") return value;

  const projected: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (RENTER_PRIVATE_VALUE_FIELDS.has(normalized)) continue;
    projected[key] = renterVisibleToolOutput(entry);
  }
  return projected as unknown as T;
}
