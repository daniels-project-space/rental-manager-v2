export function pickupAreaAcceptanceForCurrentArea(input: {
  currentArea: string | null | undefined;
  reportedArea: string | null | undefined;
  accepted: boolean;
}): boolean {
  const currentArea = input.currentArea?.trim();
  const reportedArea = input.reportedArea?.trim();
  return !!currentArea && input.accepted && reportedArea === currentArea;
}

export function pickupAreaPromptInstruction(input: {
  pickupArea: string | null | undefined;
  accepted: boolean;
  bookingConfirmed: boolean;
}): string {
  if (input.bookingConfirmed) {
    return "PICKUP STATE: this rental is already confirmed. Follow the confirmed-booking pickup and exact-time instructions; do not imply a new booking action is needed.";
  }
  const pickupArea = input.pickupArea?.trim();
  if (!pickupArea) {
    return "PICKUP STATE: this account's pickup area is not verified. Say you will confirm the pickup area before asking the renter to submit, book, or lock in the request. Do not invent an area.";
  }
  if (input.accepted) {
    return `PICKUP STATE: the renter has explicitly accepted collection and return from ${pickupArea}. You may move to the next required booking step; do not repeat the location question unless they raise it again.`;
  }
  return `PICKUP STATE: the renter has not accepted collection and return from ${pickupArea}. Clearly disclose this area and ask whether it works for their dates. Until they explicitly accept, do not invite or imply that they should proceed, submit a request, book, or lock it in. You may answer questions and discuss or quote proposed changes while the request stays unsubmitted.`;
}

/** One renter-facing explanation for a listing-area / actual-pickup mismatch.
 * The configured collection arrangement is the verified operational reason;
 * temporary causes must come from owner-confirmed listing evidence. */
export function pickupAreaMismatchPromptInstruction(pickupArea: string): string {
  const area = pickupArea.trim();
  return `PICKUP AREA DIFFERENCE: If the renter asks about another area shown on the listing, explain that a listing area can differ from the handover point for a particular item. Say this item is set up for collection and return from ${area}, the confirmed pickup point for this rental, and ask whether collecting and returning there works for the dates. If they ask again after this was explained, answer the follow-up directly instead of repeating the first reply. Do not say the listed place is fake or nonexistent, and do not use “I can't arrange a handoff from [listed area]”. Never claim the item is temporarily away, on another rental, in repair, or assigned to a set unless that exact reason is owner-confirmed. Share exact meeting details only after booking confirmation.`;
}
