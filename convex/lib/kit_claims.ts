import { withoutVerificationQuestions } from "./renter_statement_scope";
import { renterItemNames } from "./renter_item_names";

export type KitEvidence = { names: string[]; contents: string[]; listing_contents?: string[]; listing_source?: "online_listings"; listing_account_slug?: string; listing_product_id?: number; listing_description_updated_at?: number; account_slug?: string; product_id?: number; booked_camera?: boolean; booked_item?: boolean; requested_item?: boolean; kind?: string; source?: string; recorded_at?: number };
const categories = [
  ["charger", /\bchargers?\b/i], ["battery", /\bbatter(?:y|ies)\b/i], ["card", /\b(?:cards?|sd|cfast|cf\s*express)\b/i],
  ["cage", /\bcages?\b/i], ["tripod", /\btripods?\b/i], ["microphone", /\b(?:mics?|microphones?)\b/i],
  ["case", /\b(?:cases?|bags?)\b/i], ["filter", /\bfilters?\b/i], ["monitor", /\bmonitors?\b/i],
  ["gimbal", /\bgimbals?\b/i], ["adapter", /\badapters?\b/i], ["ssd", /\bssd\b/i],
] as const;

/** Extract only bullets inside an explicit listing inclusion section. This
 * deliberately excludes nearby marketing combos, pickup claims and general
 * notes; the original description remains available as a separately traced
 * source in the Lab. */
export function explicitListingIncludedContents(description: string): string[] {
  const lines = description.split(/\r?\n/);
  const heading = (line: string) => line.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  const isInclusionHeading = (line: string) => {
    const clean = heading(line);
    return /^(?:what(?:'s| is) included|included in (?:this|the) (?:rental )?(?:set|kit|package)|included (?:items|contents)|(?:kit|set|package) contents)\b/i.test(clean)
      // Some active Hygglo descriptions introduce their literal contents list
      // with this sentence instead of an "Included" heading. Require the
      // colon so ordinary marketing prose cannot open an inclusion section.
      || /^in (?:this|the) (?:rental )?(?:set|kit|package),?\s+you(?:'ll| will) find\b[^.!?]{0,180}:\s*$/i.test(clean);
  };
  const start = lines.findIndex(isInclusionHeading);
  if (start < 0) return [];
  const contents: string[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (!line) continue;
    const clean = heading(line);
    if (/^(?:about us|popular combos|please(?: kindly)? note|pickup|collection|delivery|how it works|specifications|technical details)\b/i.test(clean)) break;
    const bullet = /^\s*[•*\-]\s*(.+)$/.exec(line);
    if (bullet?.[1] && bullet[1].length <= 240) contents.push(bullet[1].trim());
  }
  return [...new Set(contents)];
}

/** A compact, native answer for explicit inclusion questions, independent of
 * model wording. An incomplete manifest never proves an item is absent. */
export function requestedIncludedKitEntries(message: string, evidence: KitEvidence[]): string[] {
  if (!/\b(?:includ(?:e|es|ed)|come(?:s)? with|what(?:'s| is) (?:in|included)|supplied with)\b/i.test(message)) return [];
  if (/\b(?:extra|spare|additional|separately|instead|without|replace|swap)\b/i.test(message)) return [];
  const selected = evidence.filter(e => e.requested_item || e.booked_camera || e.booked_item);
  if (selected.length !== 1) return [];
  const requested = categories.filter(([, pattern]) => pattern.test(message));
  if (!requested.length) return [];
  return [...new Set(selected[0].contents.filter(content =>
    content.length <= 120 && !/[\n.!?;]/.test(content) &&
    !/\b(?:no|not|without|excluding|optional|available separately|subject to)\b/i.test(content) &&
    requested.some(([, pattern]) => pattern.test(content))))];
}

/** Check only inclusion details that are explicitly recorded for one selected
 * item. Other gear and specification questions remain outside this check. */
function asksCountForCategory(message: string, categoryPattern: RegExp): boolean {
  const cues = [...message.matchAll(/\b(?:how many|what number|how much|quantity|count)\b/gi)];
  return cues.some((cue) => {
    const remainder = message.slice(cue.index);
    const sentenceEnd = remainder.search(/[.!?;]/);
    let countQuestion = sentenceEnd < 0 ? remainder : remainder.slice(0, sentenceEnd);
    const nextQuestion = /\b(?:how many|what number|how much|what|which|does|do|is|are|can)\b/i.exec(countQuestion.slice(cue[0].length));
    if (nextQuestion) countQuestion = countQuestion.slice(0, cue[0].length + nextQuestion.index);
    return categoryPattern.test(countQuestion);
  });
}

export function assessIncludedKitAnswer(
  message: string,
  reply: string,
  evidence: KitEvidence[],
): { status: "pass" | "fail"; detail: string; evidence: string } | null {
  const sourcedEvidence = evidence.filter((entry) => entry.source?.trim() &&
    typeof entry.recorded_at === "number" && Number.isFinite(entry.recorded_at) && entry.recorded_at <= Date.now() + 5 * 60 * 1000);
  const expected = requestedIncludedKitEntries(message, sourcedEvidence);
  if (!expected.length) return null;
  const requestedCategories = categories.filter(([, pattern]) => pattern.test(message));
  if (!requestedCategories.length) return null;

  const selected = sourcedEvidence.filter((entry) => entry.requested_item || entry.booked_camera || entry.booked_item);
  if (selected.length !== 1) return null;

  const fail = (detail: string) => ({ status: "fail" as const, detail, evidence: expected.join("; ") });
  const positive = /\b(?:yes\b|includes?|included|comes? with|supplied with|provided with|contains?|has|have|got)\b/i.test(reply);
  if (!positive) return fail("The renter asked about a recorded kit inclusion, but the reply does not clearly confirm it.");

  for (const [category, pattern] of requestedCategories) {
    const expectedForCategory = expected.filter((line) => pattern.test(line));
    if (!expectedForCategory.length) continue;
    if (!pattern.test(reply)) return fail(`The reply does not identify the recorded ${category} inclusion.`);

    const expectedDetails = expectedForCategory.map((line) => details(line, category, pattern, true));
    const answerDetails = details(reply, category, pattern);
    const expectedTypes = [...new Set(expectedDetails.flatMap((value) => value.types))];
    const expectedCapacities = [...new Set(expectedDetails.flatMap((value) => value.capacities))];
    if (expectedTypes.length && expectedTypes.some((value) => !answerDetails.types.includes(value))) {
      return fail(`The reply does not match the recorded ${category} type.`);
    }
    if (expectedCapacities.length && expectedCapacities.some((value) => !answerDetails.capacities.includes(value))) {
      return fail(`The reply omits or contradicts the recorded ${category} capacity.`);
    }
    if (answerDetails.types.some((value) => expectedTypes.length && !expectedTypes.includes(value)) ||
        answerDetails.capacities.some((value) => expectedCapacities.length && !expectedCapacities.includes(value))) {
      return fail(`The reply includes a conflicting ${category} detail.`);
    }
    if (asksCountForCategory(message, pattern) &&
        expectedDetails.some((value) => value.quantity !== undefined) &&
        answerDetails.quantity !== expectedDetails.find((value) => value.quantity !== undefined)?.quantity) {
      return fail(`The reply omits or contradicts the recorded ${category} count.`);
    }
  }

  return { status: "pass", detail: "The explicit kit-inclusion answer matches the selected item's source-backed contents.", evidence: expected.join("; ") };
}
/** Avoid catalogue reads for unrelated uses such as “the price includes VAT”. */
export function kitClaimsNeedEvidence(text:string) {
  return /\b(?:comes with|ships with|bundled with|includes?|included)\b/i.test(text)
    && categories.some(([,pattern])=>pattern.test(text));
}
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function namesItem(text: string, name: string) {
  const tokens = normalize(name).split(" ").filter(Boolean);
  return tokens.length > 0 && new RegExp(`(?:^| )${tokens.join(" *")}(?: |$)`).test(normalize(text));
}
type ComponentDetails = { types: string[]; capacities: string[]; quantity?: number; quantityUnit?: "sets" | "units" };
const numbers: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const positiveDetail = (text: string, index: number) => !/\b(?:not|no|without|rather than|instead of)\s+(?:(?:an?|the)\s+)?$/i.test(text.slice(0, index));
/** Interpret only explicit component facts. A set is not an individual-unit count. */
function details(text: string, category: string, pattern: RegExp, recordedContent = false): ComponentDetails {
  const types: string[] = [];
  if (category === "battery") {
    for (const m of text.matchAll(/\b(?:NP[\s-]*(?:FZ100|FW50|F\d+)|LP[\s-]*E\d+[A-Z]*)\b/gi)) {
      if (positiveDetail(text, m.index!)) types.push(normalize(m[0]).replace(/ /g, ""));
    }
  }
  if (category === "card") {
    for (const m of text.matchAll(/\b(?:cf\s*express(?:\s+(?:type\s+)?[ab])?|cfast|micro\s*sd|sd(?:hc|xc)?)\b/gi)) {
      if (positiveDetail(text, m.index!)) types.push(normalize(m[0]).replace(/ /g, "").replace(/^cfexpress([ab])$/, "cfexpresstype$1"));
    }
  }
  if (category === "adapter") {
    for (const m of text.matchAll(/\b(PL|EF(?:-S)?|RF|E|L)\s*(?:-?\s*to\s*-?|[-–—→])\s*(?:(?:Sony|Canon|Leica)\s+)?(PL|EF(?:-S)?|RF|E|L)\b/gi))
      if (positiveDetail(text, m.index!)) types.push(`adapter_${normalize(m[1])}_${normalize(m[2])}`);
  }
  const capacities = category === "card" || category === "ssd"
    ? [...text.matchAll(/\b(\d+(?:\.\d+)?)\s*(GB|TB)\b/gi)].filter(m => positiveDetail(text, m.index!)).map(m => `${Number(m[1])}${m[2].toLowerCase()}`) : [];
  const noun = pattern.exec(text);
  const prefix = noun ? text.slice(0, noun.index) : "";
  // Ignore model/capacity digits; only a separate quantity or explicit × marker counts.
  const quantityMatch = [...prefix.matchAll(/(?:^|\s)(one|two|three|four|five|six|seven|eight|nine|ten|\d+)(?:\s*[x×]\s*|\s+|$)/gi)]
    .find(m => !/^(?:GB|TB)\b/i.test(prefix.slice(m.index! + m[0].length).trim()));
  const suffixQuantity = noun ? /^\s*(?:\((?:x|×)?\s*)?(\d+)\s*(?:[x×]\s*)?(?:\)|$)/i.exec(text.slice(noun.index + noun[0].length)) : null;
  const sets = /\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s*[x×]?\s*sets?\b/i.exec(text);
  const quantityUnit=/\bsets?\b/i.test(text)?"sets" as const:"units" as const;
  const quantity = quantityUnit === "sets" ? (sets ? numbers[sets[1].toLowerCase()] ?? Number(sets[1]) : undefined)
    : quantityMatch ? (numbers[quantityMatch[1].toLowerCase()] ?? Number(quantityMatch[1]))
    : suffixQuantity ? Number(suffixQuantity[1])
    : recordedContent && category === "adapter" && noun?.[0].toLowerCase() === "adapter" ? 1 : undefined;
  return { types, capacities, quantity, quantityUnit };
}
function supports(claim: ComponentDetails, proof: ComponentDetails) {
  return claim.types.every(t => proof.types.includes(t) || t === "cfexpress" && proof.types.some(p => p.startsWith("cfexpresstype")))
    && claim.capacities.every(c => proof.capacities.includes(c))
    && (claim.quantity === undefined || claim.quantity === proof.quantity && claim.quantityUnit === proof.quantityUnit);
}
function conflicts(claim: ComponentDetails, proof: ComponentDetails) {
  return claim.types.some(t => proof.types.length > 0 && !proof.types.includes(t) && !(t === "cfexpress" && proof.types.some(p => p.startsWith("cfexpresstype"))))
    || claim.capacities.some(c => proof.capacities.length > 0 && !proof.capacities.includes(c))
    || (claim.quantity !== undefined && proof.quantity !== undefined && (claim.quantity !== proof.quantity || claim.quantityUnit !== proof.quantityUnit));
}
const componentParts = (s: string) => s.split(/[,;()]|\balong\s+with\b|\bwith\b|\band\b|\bplus\b/gi);
function ownersForReference(owner: string, evidence: KitEvidence[]) {
  const explicit = evidence.filter(e => e.names.some(n => n && namesItem(owner, n)));
  const booked = evidence.filter(e => e.booked_item === true || e.booked_camera === true);
  if (explicit.length) return /\byour\b/i.test(owner) ? explicit.filter(e => booked.includes(e)) : explicit;
  const reference = normalize(owner).replace(/\s+(?:already|still|currently)$/, "");
  if (/^the camera(?:\s+(?:kit|set))?$/.test(reference)) {
    // A definite camera reference is safe only when every native owner is
    // typed and there is exactly one camera, confirmed on this booking.
    if (evidence.some(e => !e.kind && e.booked_camera !== true)) return [];
    const cameras = evidence.filter(e => e.booked_camera === true || /^camera(?:_body)?$/.test(e.kind ?? ""));
    return cameras.length === 1 && cameras[0].booked_camera === true ? cameras : [];
  }
  const match = /^your\s+(?:(?:booked|confirmed|rental)\s+)*(camera(?:\s+(?:kit|set))?|lens(?:\s+(?:kit|set))?|kit|set|booking|setup|package|order)$/.exec(reference);
  if (!match) return [];
  if (/^lens/.test(match[1])) return booked.filter(e => e.kind === "lens");
  const cameras = booked.filter(e => e.booked_camera === true);
  return cameras.length || /^camera/.test(match[1]) ? cameras : booked;
}
/** Bind each passive inclusion to its owner before splitting component lists.
 * A named adapter or alternative lens isn't itself the camera kit's owner. */
function inclusionOwners(text: string, evidence: KitEvidence[]) {
  const scopes: KitEvidence[][] = [];
  const booked = evidence.filter(e => e.booked_camera);
  // A relative inclusion clause describes the component before the comma.
  const joined = text.replace(/,\s*(?:which|that)\s+(?:is|are)\s+(?:already\s+)?included\b/gi, " included");
  const marked = joined.replace(/\bincluded\s+(?:with|in|as\s+part\s+of)\s+([^,;.()]+?)(?=\s+\b(?:and|plus|along|with|at|for|because|which|that|but)\b|[,;.()]|$)/gi, (_whole, owner: string) => {
    const owners = ownersForReference(owner, evidence);
    const index = scopes.push(owners) - 1;
    return `included __kit_owner_${index}__`;
  });
  // A booking's included component can also be stated without an owner tail.
  const bookingReference = /\byour\s+(?:booking|(?:booked|rental)\s+(?:camera\s+)?kit)\b/i.test(text);
  return { scopes, text: bookingReference ? marked.replace(/\bincluded\b(?!\s+__kit_owner_)/gi, () => {
    const index = scopes.push(booked) - 1;
    return `included __kit_owner_${index}__`;
  }) : marked };
}
/** Negative/optional offers are not claims of included contents. Preserve item attribution. */
export function unsupportedKitClaims(text: string, evidence: KitEvidence[], initialNames: string[] = [], bookedNames: string[] = []) {
  evidence = evidence.map(e => ({...e, names: [...new Set(e.names.flatMap(renterItemNames))]}));
  const bookedAliases = bookedNames.flatMap(renterItemNames);
  const bookingContents = [...bookedNames, ...evidence.filter(e => e.names.some(name => bookedAliases.some(booked => normalize(name) === normalize(booked)))).flatMap(e => e.contents)];
  const failures: { sentence: string; content: string }[] = [];
  const selected = evidence.filter(e => e.names.some(n => initialNames.some(i => normalize(i) === normalize(n))));
  let subject: KitEvidence[] = selected.length === 1 ? selected : [];
  let includedList = false;
  for (const originalSentence of text.split(/(?<=[.!?])\s+|\n/)) {
    const sentence = withoutVerificationQuestions(originalSentence);
    if (!sentence.trim()) continue;
    const match = /\b(?:comes with|ships with|bundled with|includes?|included)\b/i.exec(sentence);
    // Included objects cannot replace the owner of an active contents claim.
    // A generic "the kit includes ..." retains its preceding camera subject.
    const ownerText=match&&match[0].toLowerCase()!=="included" ? sentence.slice(0,match.index) : sentence;
    const named = evidence.filter(e => e.names.some(name => name && namesItem(ownerText, name)));
    if (named.length) subject = named;
    // A generic kit can identify itself by naming its camera body first:
    // "The kit includes the Sony A7 III body, 3 batteries ...". Treat the
    // body as the owner only when one typed camera matches; lenses and other
    // included accessories must never supply their own parent-kit evidence.
    const leadingBody = match && /^\s*(?:the|this)\s+(?:camera\s+)?kit\s*$/i.test(ownerText)
      ? /^\s*(?:the\s+)?([^,;]+?\s+body)\s*[,;]/i.exec(sentence.slice(match.index + match[0].length))?.[1] : undefined;
    const bodyOwners = leadingBody ? evidence.filter(e => /^camera(?:_body)?$/.test(e.kind ?? "") &&
      e.names.some(n => n && namesItem(leadingBody, n))) : [];
    if (bodyOwners.length === 1) subject = bodyOwners;
    // In a replacement proposal both cameras are mentioned, but a following
    // "the kit" refers to the replacement, not both kits together. Resolve
    // only a single explicitly named destination; ambiguous choices remain
    // multi-owner and therefore fail closed.
    const replacement = /\breplacing\s+(.+?)\s+with\s+(.+?)(?=\s+\b(?:would|will|could|should|brings?|means?)\b|[,;.]|$)/i.exec(ownerText);
    const replacementSource = replacement?.[1].replace(/^\s*(?:the|your)\s+/i, "").trim();
    const selectedSource = replacementSource && normalize(replacementSource).length >= 4 && selected.length === 1 &&
      selected[0].names.some(n => normalize(n) === normalize(replacementSource) || normalize(n).startsWith(`${normalize(replacementSource)} `));
    if (replacement && (selectedSource || evidence.some(e => e.names.some(n => n && namesItem(replacement[1], n))))) {
      const target = evidence.filter(e => e.names.some(n => n && namesItem(replacement[2], n)));
      if (target.length === 1) subject = target;
    }
    // "Replacing the BMPCC would remove its included kit" refers to the
    // single selected booking, even if a different camera was discussed in
    // the previous sentence. Resolve the abbreviated owner only against that
    // selected identity; never borrow accessories from an unrelated option.
    const removedOwner=/\b(?:replacing|removing|swapping)\s+(?:the|your)\s+(.+?)\s+(?:would|will)\s+(?:also\s+)?remove\s+its\b/i.exec(sentence)?.[1];
    if (!named.length && removedOwner && normalize(removedOwner).length>=4) {
      const booking = selected.length ? selected : evidence.filter(e=>e.booked_item || e.booked_camera);
      const exact = booking.filter(e=>e.names.some(n=>normalize(n)===normalize(removedOwner) || normalize(n).startsWith(`${normalize(removedOwner)} `)));
      if(exact.length===1)subject=exact;
    }
    const bullet = includedList && /^\s*(?:[-•*]\s+|\d+\s*[x×]\s+)/i.test(sentence);
    if (!match && !bullet) { includedList = false; continue; }
    if (/\b(?:does not|doesn't|not|without)\s+(?:come|ship|include)/i.test(sentence)) { includedList = false; continue; }
    if (match) includedList = /:\s*$/.test(sentence);
    let claimed = match ? sentence.slice(match.index + match[0].length) : sentence;
    if (match?.[0].toLowerCase() === "included") claimed = sentence;
    claimed = claimed.split(/\b(?:but not|except|excluding|without)\b/i)[0];
    const scoped = inclusionOwners(claimed, evidence);
    claimed = scoped.text;
    // For active "X includes Y", only X owns the claimed contents. Names
    // inside Y must not lend their own kit facts to X.
    const activeReference = match && match[0].toLowerCase() !== "included" ? sentence.slice(0, match.index) : null;
    const hasActiveOwner = activeReference !== null && (/^\s*your\b/i.test(activeReference)
      || evidence.some(e => e.names.some(n => n && namesItem(activeReference, n))));
    const wholeBooking = activeReference !== null && bookedNames.length > 0 &&
      /^\s*(?:(?:your|the|this|current|existing|confirmed)\s+(?:booking|order|basket)\b|(?:your|the|this)\s+(?:updated|current|confirmed|booked|rental)\s+setup\b)/i.test(activeReference) &&
      !/\b(?:kit|camera|body|lens|adapter)\b/i.test(activeReference) &&
      !/\b(?:which|that)\s+(?:includes?|comes with)|\b(?:kit|camera|body)\s+(?:includes?|comes with)/i.test(claimed);
    const candidates = wholeBooking ? [{names: [], contents: bookingContents}] : hasActiveOwner ? ownersForReference(activeReference!, evidence)
      : named.length ? named : subject.length ? subject : evidence;
    if (!evidence.length) continue; // unknown-kit guard handles missing evidence separately
    for (const [content, pattern] of categories) {
      const claims = componentParts(claimed.replace(/\bbattery\s+chargers?\b/gi, "charger").replace(/\b(?:built[ -]?in|internal)\s+(?:variable\s+)?ND\s+filters?\b/gi, "intrinsic camera ND")).filter(c => !/^\s*(?:not|no|without|rather than|instead of)\b/i.test(c) && pattern.test(c));
      if (claims.some(raw => {
        const scope = /__kit_owner_(\d+)__/.exec(raw);
        const owners = scope ? scoped.scopes[Number(scope[1])] : candidates;
        const claim = details(raw.replace(/__kit_owner_\d+__/g, ""), content, pattern);
        const physicalSupport = owners.length > 0 && owners.every(e => e.contents.some(entry =>
          componentParts(entry).some(part => pattern.test(part) && supports(claim, details(part, content, pattern, true)))));
        if (physicalSupport) return false;
        // An exact, successful get_listing_context receipt may support claims
        // that are explicitly attributed to the listing. It cannot override
        // an incompatible physical mapping (for example, a stale battery
        // count), and descriptions never prove stock, pickup or price.
        const attributedToListing = /\b(?:the\s+)?(?:listing|description)\s+(?:also\s+)?(?:says|states|specifies|describes|lists|shows|notes)\b|\baccording\s+to\s+(?:the\s+)?(?:listing|description)\b|\b(?:described|listed|specified|noted)\s+in\s+(?:the\s+)?(?:listing|description)\b|\bas\s+(?:listed|described)\b/i.test(originalSentence);
        const listingOwners = owners.length ? owners : selected.length === 1 ? selected : [];
        if (!attributedToListing || !listingOwners.length || !listingOwners.every(e => e.listing_source === "online_listings" && !!e.listing_contents?.length)) return true;
        const physicalEntries = listingOwners.flatMap(e => e.contents.flatMap(entry => componentParts(entry).filter(part => pattern.test(part))));
        if (physicalEntries.some(part => conflicts(claim, details(part, content, pattern, true)))) return true;
        return !listingOwners.every(e => e.listing_contents!.some(entry =>
          componentParts(entry).some(part => pattern.test(part) && supports(claim, details(part, content, pattern, true)))));
      })) {
        failures.push({ sentence: originalSentence.trim(), content });
      }
    }
  }
  return failures;
}
