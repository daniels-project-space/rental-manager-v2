"use client";

import { useAction, useConvexAuth, useQuery } from "convex/react";
import { useId, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

export function websiteHandoverMethod(method: string | null | undefined, leg: "out" | "back") {
  if (method === "delivery") return leg === "out" ? "Courier delivery" : "Courier collection";
  if (method === "collection") return leg === "out" ? "Renter pickup" : "Renter drop-off";
  return null;
}

export default function WebsiteDeliveryDetails({ reservationId }: { reservationId: string }) {
  return <ScopedDeliveryDetails key={reservationId} reservationId={reservationId as Id<"reservations">} />;
}

type Details = FunctionReturnType<typeof api.websiteVerification.deliveryDetails>;
type Result = { state: "loading" | "error" } | { state: "ready"; details: Details };

function ScopedDeliveryDetails({ reservationId }: { reservationId: Id<"reservations"> }) {
  const { isAuthenticated } = useConvexAuth();
  const owner = useQuery(api.auth.state, isAuthenticated ? {} : "skip");
  if (!isAuthenticated || !owner?.isOwner) return null;
  return <DeliveryDisclosure reservationId={reservationId} />;
}

function DeliveryDisclosure({ reservationId }: { reservationId: Id<"reservations"> }) {
  const load = useAction(api.websiteVerification.deliveryDetails);
  const panelId = useId();
  const request = useRef(0);
  const [result, setResult] = useState<Result | null>(null);

  async function open() {
    const id = ++request.current;
    setResult({ state: "loading" });
    try {
      const details = await load({ reservationId });
      if (request.current === id) setResult({ state: "ready", details });
    } catch {
      if (request.current === id) setResult({ state: "error" });
    }
  }

  function toggle() {
    if (!result) { void open(); return; }
    request.current++;
    setResult(null);
  }

  return <section className="my-2 text-xs" onClick={event => event.stopPropagation()}>
    <button type="button" className="text-blue-300 underline" aria-expanded={result !== null} aria-controls={panelId} onClick={toggle}>
      {result ? "Hide website delivery details" : "Website delivery details"}
    </button>
    {result && <div id={panelId} className="mt-2 rounded-lg border border-slate-700 bg-slate-950/70 p-3 text-slate-200">
      {result.state === "loading" && <p role="status">Loading website delivery details…</p>}
      {result.state === "error" && <p role="alert">Could not load website delivery details. <button type="button" className="text-blue-300 underline" onClick={() => void open()}>Retry</button></p>}
      {result.state === "ready" && <DeliveryFacts details={result.details} />}
    </div>}
  </section>;
}

function DeliveryFacts({ details }: { details: Details }) {
  if (details.kind === "unavailable") return <p>Website delivery details are unavailable for this rental.</p>;
  if (details.kind === "pickup") return <p>The website booking is set to renter pickup and drop-off.</p>;
  return <dl className="space-y-2">
    <div><dt className="text-slate-400">Delivery type</dt><dd>{details.legs === "round_trip" ? "Courier delivery and collection" : details.legs === "one_way" ? "One-way courier delivery · renter drop-off" : "Courier delivery · return method not recorded"}</dd></div>
    <div><dt className="text-slate-400">Delivery postcode</dt><dd>{details.postcode ?? "Not recorded"}</dd></div>
    <div><dt className="text-slate-400">Delivery address</dt><dd className="whitespace-pre-line break-words">{details.address ?? "Not recorded"}</dd></div>
  </dl>;
}
