import { describe, expect, it } from "vitest";
import { isLondonNight, londonMinutesSinceMidnight, nextLondonMorning } from "./london_night";

describe("London night window", () => {
  it("maps 23:59 and 07:00 London to UTC in GMT and BST", () => {
    const janLate = new Date("2026-01-15T23:59:00Z");
    const janMorning = new Date("2026-01-16T07:00:00Z");
    const julLate = new Date("2026-07-15T22:59:00Z");
    const julMorning = new Date("2026-07-16T06:00:00Z");
    expect(londonMinutesSinceMidnight(janLate)).toBe(23 * 60 + 59);
    expect(londonMinutesSinceMidnight(janMorning)).toBe(7 * 60);
    expect(londonMinutesSinceMidnight(julLate)).toBe(23 * 60 + 59);
    expect(londonMinutesSinceMidnight(julMorning)).toBe(7 * 60);
    expect(isLondonNight(janLate)).toBe(false);
    expect(isLondonNight(janMorning)).toBe(false);
    expect(isLondonNight(julLate)).toBe(false);
    expect(isLondonNight(julMorning)).toBe(false);
    expect(isLondonNight(new Date("2026-01-15T00:00:00Z"))).toBe(true);
    expect(isLondonNight(new Date("2026-07-15T23:00:00Z"))).toBe(true);
    expect(isLondonNight(new Date("2026-01-15T06:59:00Z"))).toBe(true);
    expect(isLondonNight(new Date("2026-07-16T05:59:00Z"))).toBe(true);
  });

  it("lands the next 07:00 local on the spring-forward and fall-back nights", () => {
    const spring = nextLondonMorning(new Date("2025-03-30T02:00:00Z"));
    const autumn = nextLondonMorning(new Date("2025-10-26T02:30:00Z"));
    expect(new Date(spring).toISOString()).toBe("2025-03-30T06:00:00.000Z");
    expect(new Date(autumn).toISOString()).toBe("2025-10-26T07:00:00.000Z");
    expect(londonMinutesSinceMidnight(new Date(spring))).toBe(420);
    expect(londonMinutesSinceMidnight(new Date(autumn))).toBe(420);
    expect(nextLondonMorning(new Date("2026-01-15T02:00:00Z"))).toBe(Date.parse("2026-01-15T07:00:00Z"));
    expect(nextLondonMorning(new Date("2026-01-15T12:00:00Z"))).toBe(Date.parse("2026-01-16T07:00:00Z"));
    expect(nextLondonMorning(new Date("2026-07-15T01:00:00Z"))).toBe(Date.parse("2026-07-15T06:00:00Z"));
    expect(nextLondonMorning(new Date("2026-07-15T15:00:00Z"))).toBe(Date.parse("2026-07-16T06:00:00Z"));
  });
});
