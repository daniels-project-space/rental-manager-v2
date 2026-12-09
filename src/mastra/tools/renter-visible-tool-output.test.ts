import { describe, expect, it } from "vitest";
import { renterVisibleToolOutput } from "./renter-visible-tool-output";

describe("renter-visible tool facts", () => {
  it("keeps rental facts while removing private replacement values at every depth", () => {
    const output = renterVisibleToolOutput({
      target: "BMPCC 6K Full Frame",
      target_replacement_cost_gbp: 2200,
      replacement_value_comparisons: [{
        original: { name: "BMPCC 6K Full Frame", value_gbp: 2200 },
        alternative: { name: "GoPro 12 Hero", value_gbp: 300 },
      }],
      alternatives: [{
        name: "GoPro 12 Hero",
        replacement_cost_gbp: 300,
        daily_price_gbp: 18,
        availability: { available: true, free_units: 3 },
      }],
    });

    expect(output).toEqual({
      target: "BMPCC 6K Full Frame",
      alternatives: [{
        name: "GoPro 12 Hero",
        daily_price_gbp: 18,
        availability: { available: true, free_units: 3 },
      }],
    });
  });
});
