import { describe, expect, it } from "vitest";
import {
  pickupAreaAcceptanceForCurrentArea,
  pickupAreaMismatchPromptInstruction,
  pickupAreaPromptInstruction,
} from "./renter-bot-pickup-prompt";

describe("renter pickup prompt state", () => {
  it("only carries acceptance forward for the same configured account area", () => {
    expect(pickupAreaAcceptanceForCurrentArea({
      currentArea: "Northumberland Street",
      reportedArea: "Northumberland Street",
      accepted: true,
    })).toBe(true);
    expect(pickupAreaAcceptanceForCurrentArea({
      currentArea: "Northumberland Street",
      reportedArea: "Shoreditch",
      accepted: true,
    })).toBe(false);
    expect(pickupAreaAcceptanceForCurrentArea({
      currentArea: "Northumberland Street",
      reportedArea: "Northumberland Street",
      accepted: false,
    })).toBe(false);
  });

  it("keeps an unaccepted pickup area from becoming a booking invitation", () => {
    const instruction = pickupAreaPromptInstruction({
      pickupArea: "Northumberland Street",
      accepted: false,
      bookingConfirmed: false,
    });
    expect(instruction).toContain("has not accepted");
    expect(instruction).toContain("do not invite");
    expect(instruction).toContain("You may answer questions and discuss or quote proposed changes");
  });

  it("allows the next booking step after acceptance and handles unknown areas safely", () => {
    expect(pickupAreaPromptInstruction({
      pickupArea: "Northumberland Street",
      accepted: true,
      bookingConfirmed: false,
    })).toContain("explicitly accepted");
    expect(pickupAreaPromptInstruction({
      pickupArea: null,
      accepted: false,
      bookingConfirmed: false,
    })).toContain("pickup area is not verified");
  });

  it("does not ask an already confirmed renter to submit a new request", () => {
    expect(pickupAreaPromptInstruction({
      pickupArea: "Northumberland Street",
      accepted: false,
      bookingConfirmed: true,
    })).toContain("already confirmed");
  });

  it("gives one truthful, renter-friendly explanation for a listing-area mismatch", () => {
    const instruction = pickupAreaMismatchPromptInstruction("Northumberland Street area");
    expect(instruction).toContain("this item is set up for collection and return from Northumberland Street area");
    expect(instruction).toContain("listing area can differ from the handover point");
    expect(instruction).toContain("ask whether collecting and returning there works");
    expect(instruction).toContain("unless that exact reason is owner-confirmed");
    expect(instruction).not.toContain("the listed location is fake");
  });
});
