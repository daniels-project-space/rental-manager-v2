import { describe, expect, it } from "vitest";
import { refreshOnceQueries } from "./use-once-query";

describe("one-shot dashboard query cache", () => {
  it("exposes a refresh that panels can call without a live subscription", () => {
    expect(() => refreshOnceQueries()).not.toThrow();
  });
});
