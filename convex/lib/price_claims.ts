import { bestMatch, isGenericItemQuery } from "./item_name_match";
import { withoutBookingRecord, type BookingRecord } from "./booking_record";
import { inclusiveRentalDays } from "./hygglo_pricing";
import { claimDateScope } from "./claim_date_scope";
import { renterItemNames } from "./renter_item_names";
import { shortItemName } from "./item_display_name";
import type { StockRequest } from "./stock_claims";
import { lensClaimReferences, declaredLensReferences } from "./lens_claim_references";
import { claimedRentalDays, withoutDurationReference } from "./claim_duration";
import { amendmentMoneyClaims } from "./renter_amendment_money";
import { itemReferenceLabel, itemQuoteRow, itemQuoteTotalPrefix, itemQuoteGroups, itemQuoteDateScope, parenthesizedPriceBreakdowns } from "./renter_claim_structure";

/** Server-returned quotes. A number alone is never a receipt. */
export type PriceEvidence = {
  names: string[]; kind: "rental" | "basket" | "replacement";
  quote_role?: "base" | "proposed_line" | "addition" | "inquiry";
  daily_rate_gbp?: number; base_rate_gbp?: number; total_gbp?: number;
  /** Transaction receipt for an already-applied Lab travel adjustment. */
  travel_adjustment?: { base_total_gbp: number; amount_gbp: number; total_gbp: number };
  days?: number; quantity?: number; start_date?: string; end_date?: string;
  items?: Array<{name:string;quantity:number}>;
  proposal?: {base_physical_identity_key?:string;base_total_gbp?:number;removed_listings?:Array<{product_id:number;quantity:number}>;removed_items?:Array<{name:string;quantity:number}>;base_items:Array<{name:string;quantity:number}>;added_items:Array<{name:string;quantity:number;aliases?:string[]}>;added_listings?:Array<{product_id:number;quantity:number}>;additional_cost_gbp?:number;physical_identity_key?:string};
  date_proposal?: import("./renter_date_proposal").DateProposalEvidence;
  call_id: string; source: string;
  required_accessory_names?: string[];
};
const norm = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/\b(pl|ef)\s*(?:to|→)\s*(sony\s+e|l|rf|ef|e)\s*(?:mount\s*)?(?:adapter)?\b/g,(_,from:string,to:string)=>`mountadapter ${from} ${to.replace(/^sony\s+/,"")}`).replace(/\bmount\s+adapter\b/g,"mountadapter").replace(/[^a-z0-9]+/g, " ").trim();
const aliases = (names: string[]) => [...new Set(names.flatMap(n => renterItemNames(n).flatMap(a => [norm(a), norm(shortItemName(a)), norm(a.replace(/^Sony\s+(?=(?:FX\d+|A7)\b)/i, ""))])))];

/**
 * Resolve inquiry context once from server-verified generation evidence.
 * The Lab, production draft guard, and send-time recheck must agree about
 * whether a quote belongs to a fresh inquiry or an existing booking.
 */
export function hasVerifiedNewInquiryContext(evidence?: {
  rental_request?: { kind?: unknown } | null;
  stock_quotes?: ReadonlyArray<{ new_inquiry?: unknown }> | null;
  stock?: ReadonlyArray<{ new_inquiry?: unknown }> | null;
  prices?: ReadonlyArray<PriceEvidence> | null;
} | null): boolean {
  return evidence?.rental_request?.kind === "inquiry" ||
    evidence?.stock_quotes?.some(quote => quote.new_inquiry === true) === true ||
    evidence?.stock?.some(receipt => receipt.new_inquiry === true) === true ||
    evidence?.prices?.some(price => price.kind === "basket" &&
      price.source === "native_inquiry_basket" && price.quote_role === "inquiry") === true;
}

/** A supported lens price does not price the adapter needed to use it. */
export function incompleteSetupQuotes(text: string, evidence: PriceEvidence[]): string[] {
  const amounts = (part: string) => [...part.matchAll(/£\s*(\d+(?:\.\d{1,2})?)/g)].map(match => Number(match[1]));
  const mentions = (part: string, names: string[]) => aliases(names).some(name => name && ` ${norm(part)} `.includes(` ${name} `));
  const details = new Set<string>();
  const contexts = [...evidence];
  for (const basket of evidence) {
    if (basket.kind !== "basket" || basket.source !== "native_lab_proposal" || !basket.proposal?.added_items) continue;
    const adapterNames = basket.proposal.added_items.map(item => item.name).filter(name => /\bmountadapter\b/.test(norm(name)));
    const primaryNames = basket.proposal.added_items.map(item => item.name).filter(name => !adapterNames.includes(name));
    if (adapterNames.length && primaryNames.length) contexts.push({ ...basket, names: primaryNames, required_accessory_names: adapterNames });
  }
  for (const primary of contexts) {
    if (!primary.required_accessory_names?.length) continue;
    const quoted = text.split(/(?<=[.!?])\s+|\n+/).some(part => mentions(part, primary.names) && amounts(part).length && !/\b(?:unavailable|not available|can't offer|cannot offer)\b/i.test(part));
    if (!quoted) continue;
    for (const accessory of primary.required_accessory_names) {
      const componentPrices = evidence.filter(item => item.kind === "rental" && samePriceNames(item.names, [accessory]));
      const pricedSeparately = text.split(/(?<=[.!?])\s+|\n+|[,;]|\b(?:and|plus|with)\b/i).some(part => mentions(part, [accessory]) && amounts(part).some(amount => componentPrices.some(price => amount === price.daily_rate_gbp || amount === price.total_gbp)));
      const pricedTogether = evidence.some(item => item.kind === "basket" && item.proposal?.added_items && item.total_gbp != null &&
        item.proposal.added_items.some(line => samePriceNames([line.name], primary.names)) &&
        item.proposal.added_items.some(line => samePriceNames([line.name], [accessory])) &&
        amounts(text).includes(item.total_gbp) && /\b(?:total|extra|additional|together|combined|both)\b/i.test(text));
      if (!pricedSeparately && !pricedTogether) details.add(`The quoted setup requires ${accessory}, but its cost is omitted. Quote every required component or the verified complete additional/basket total; the lens-only price is not the usable setup price.`);
    }
  }
  return [...details];
}
export const samePriceNames = (a: string[], b: string[]) => aliases(a).some(n => aliases(b).includes(n));
const cents = (n: number) => Math.round(n * 100);
/** Presentation nouns do not change a fully identified model. Only strip a
 * trailing category caption here, never variant, kit, mount or feature words. */
function priceReference<T extends {names:string[]}>(label:string,known:T[]) {
  const direct=bestMatch(label,known,item=>item.names[0],item=>item.names);
  if(direct.confident)return direct;
  return bestMatch(itemReferenceLabel(label,/\b\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?\s*mm\b/i.test(label)?"lens":"camera"),known,item=>item.names[0],item=>item.names);
}
/** A completed contents parenthesis belongs to the preceding amount. Its
 * internal conjunctions cannot turn the next item's price into a basket. */
function priceClauseAfterAmount(segment:string) {
  const trimmed=segment.trimStart();
  if(!trimmed.startsWith("("))return segment;
  let depth=0;
  for(let index=0;index<trimmed.length;index++) {
    if(trimmed[index]==="£")return segment;
    if(trimmed[index]==="(")depth++;
    else if(trimmed[index]===")" && --depth===0) {
      const rest=trimmed.slice(index+1);
      return /^\s*(?:and|plus)\s+/i.test(rest) ? rest.replace(/^\s*(?:and|plus)\s+/i,"") : segment;
    }
  }
  return segment;
}

/** Checks recognised currency claims against their subject, purpose and scope. */
export function unsupportedPriceClaims(text: string, evidence: PriceEvidence[], request: StockRequest, latestRenterMessage="",record?:BookingRecord|null, verifiedDeliveryFeeGbp?:number|null,newInquiry=false) {
  text=withoutBookingRecord(text,record);
  const failures: string[] = [];
  const moneyRoles = new Map(amendmentMoneyClaims(text).map(claim => [claim.index, claim.role]));
  const known = [...request.items.map(i => ({ names: [i.name, ...(i.aliases ?? [])], quantity: i.quantity })),
    ...evidence.filter(e => e.kind !== "basket").map(e => ({ names: e.names, quantity: undefined })),
    ...evidence.flatMap(e=>(e.proposal?.added_items??[]).map(i=>({names:[i.name],quantity:undefined})))];
  const same = samePriceNames;
  // Ordinary replies shorten a receipted "Canon EF 16-35mm f2.8" to
  // "16-35mm". Resolve that shorthand only when every matching native name
  // identifies the same item; two brands/mounts with that range remain ambiguous.
  const focalSubjects = new Map([...lensClaimReferences(known, same)].map(([key, entry]) => [key, entry.names]));
  const names = [...new Set([...known.flatMap(k => aliases(k.names)), ...focalSubjects.keys()])].filter(Boolean).sort((a,b) => b.length-a.length);
  const duration = inclusiveRentalDays(request.start_date, request.end_date);
  const breakdowns=parenthesizedPriceBreakdowns(text);
  const quoteGroups=itemQuoteGroups(text);
  const distinctKnown=known.filter((item,index)=>!known.slice(0,index).some(previous=>same(previous.names,item.names)));
  // A checkout-verified delivery quote can support an all-in total only when
  // it is paired with the exact current basket quote for the same dates and
  // physical item quantities. A fee by itself must never authorize an
  // arbitrary rental-plus-delivery amount.
  const deliveryBaseTotals: number[] = [];
  if (typeof verifiedDeliveryFeeGbp === "number" && Number.isFinite(verifiedDeliveryFeeGbp) &&
      request.start_date && request.end_date && duration != null && request.items.length) {
    for (const quote of evidence) {
      if (quote.kind !== "basket" || quote.total_gbp == null || !Number.isFinite(quote.total_gbp) ||
          !quote.call_id || !quote.source || quote.days !== duration ||
          quote.start_date !== request.start_date || quote.end_date !== request.end_date ||
          !quote.items || quote.items.length !== request.items.length || quote.proposal || quote.date_proposal ||
          quote.quote_role === "addition" || quote.quote_role === "proposed_line") continue;
      const remaining = [...quote.items];
      const matchesCurrentBasket = request.items.every(item => {
        const index = remaining.findIndex(line =>
          same([item.name, ...(item.aliases ?? [])], [line.name]) && line.quantity === item.quantity,
        );
        if (index < 0) return false;
        remaining.splice(index, 1);
        return true;
      });
      if (matchesCurrentBasket && remaining.length === 0) deliveryBaseTotals.push(quote.total_gbp);
    }
  }
  const renterAskedDeliveryTotal = /\b(?:delivery|courier)\b/i.test(latestRenterMessage) &&
    /\b(?:total|overall|altogether)\b/i.test(latestRenterMessage);
  let subject: string[] = request.items.length === 1 ? [request.items[0].name, ...(request.items[0].aliases ?? [])] : [];
  let subjectQuantity: number | undefined;
  let pendingProposalTotal = false;
  const quotedGroup=(pos:number)=>{
    const rows=text.slice(0,pos).split(/\n/);rows.pop();
    while(rows.length&&!rows.at(-1)!.trim())rows.pop();
    const group:Array<{names:string[];quantity:number}>=[];
    while(rows.length) {
      const bullet=itemQuoteRow(rows.at(-1)!);
      if(!bullet)break;
      rows.pop();
      const count=/^(\d+|one|two|three|four)(?:\s+[x×]?\s*|[x×]\s*)/i.exec(bullet);
      const label=bullet.slice(count?.[0].length??0).trim();
      const distinct=known.filter((item,index)=>!known.slice(0,index).some(previous=>same(previous.names,item.names)));
      const match=priceReference(label,distinct);
      const named=match.confident ? match.match : null;
      if(!named)return [];
      group.unshift({names:named.names,quantity:count ? ({one:1,two:2,three:3,four:4} as Record<string,number>)[count[1].toLowerCase()]??Number(count[1]) : 1});
    }
    return group;
  };
  let consumed = 0;
  let pricedComponents: Array<{names:string[];quantity:number}> = [];
  for (const m of text.matchAll(/£\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g)) {
    const pos = m.index!;
    if (/\n\s*\n/.test(text.slice(consumed, pos))) pricedComponents = [];
    // Normalise identities within clauses, retaining boundaries so a camera
    // mention cannot absorb a later pronoun from another sentence.
    const before = text.slice(consumed, pos).split(/;|\n|(?<=[.!?])\s+/).map(norm).join(" . ");
    let lastName = "", lastAt = -1, lastEnd = -1;
    for (const n of names) {
      const at = (` ${before} `).lastIndexOf(` ${n} `);
      if (at >= 0 && (at+n.length > lastEnd || (at+n.length === lastEnd && n.length > lastName.length))) { lastAt = at; lastEnd = at+n.length; lastName = n; }
    }
    if (lastAt >= 0) subject = focalSubjects.get(lastName) ?? [lastName];
    // Explicit unknown camera identities must not inherit the previous quote.
    const models = [...before.matchAll(/\b(?:pyxis(?:\s+\d+k)?|fx\s*\d+[a-z]*|a7\s*(?:iii|ii|iv|v|\d+)|(?:canon\s+)?(?:r5c?|r6|c70)|(?:blackmagic|bmpcc)\s+(?!(?:kit|set|booking)\b)[^£.!?]{0,55})\b/g)];
    const unknown = models.at(-1);
    if (unknown && unknown.index! > Math.max(-1, lastAt) && !names.some(n => (` ${n} `).includes(` ${unknown[0].trim()} `))) subject = [norm(unknown[0])];
    // The last qualified lens can occur in an earlier offer sentence. A
    // shared focal range must not erase its explicit brand or mount.
    const declaredLens = declaredLensReferences(before).at(-1);
    if (declaredLens && !focalSubjects.has(declaredLens) && before.lastIndexOf(declaredLens)+declaredLens.length >= lastEnd-1) subject=[declaredLens];
    const rawSegment = text.slice(consumed,pos).split(/;|\n|(?<=[.!?])\s+/).at(-1) ?? "";
    // After the prior currency amount, a rate suffix belongs to that amount:
    // "lens is £50 (£25/day) and the adapter is £20" names only the adapter
    // for £20. Never treat "day" as an unreceipted member of a combined kit.
    const segment = priceClauseAfterAmount(rawSegment.replace(/^\s*(?:(?:\/\s*day|per\s+day|a\s+day)\s*\)?|\))\s*(?:and|plus)\s+/i, ""));
    // A label attached directly to a parenthesized amount owns that amount.
    // Resolve a shortened label only against distinct established identities;
    // unknown model tokens and ambiguous labels must not inherit the prior item.
    if(/\(\s*$/.test(segment) && claimedRentalDays(segment)===null && !/^\s*(?:\/\s*day|per\s+day|a\s+day)\s*\(/i.test(segment)) {
      const label=segment.replace(/\(\s*$/,"").split(/\b(?:the|your|our|my|an?)\s+/i).at(-1)?.trim()??"";
      const distinct=known.filter((item,index)=>!known.slice(0,index).some(previous=>same(previous.names,item.names)));
      const calendar=claimDateScope(label,request.start_date);
      // Monetary/calendar labels describe the preceding amount rather than
      // naming another item. Keep any equipment words outside this grammar:
      // "total for Pyxis" must still require its own equipment receipt.
      const monetaryScope=label.replace(calendar.matched_text??"","").trim();
      const calendarOnly=!!calendar.matched_text && /^(?:(?:total|price|cost|daily\s+rate)\s*)?(?:for|on|from)?$/i.test(monetaryScope);
      const match=priceReference(label,distinct);
      if(!calendarOnly && label && match.confident && match.match)subject=match.match.names;
      else if(!calendarOnly && label && !isGenericItemQuery(label))subject=[norm(label)];
    }
    const segmentDates = claimDateScope(segment, request.start_date);
    // An unchanged booking amount belongs to the current order, even when a
    // preceding paragraph discussed another item or the trailing text lists
    // supplied components. It still needs the current order's exact receipt.
    let bookingSubject = /^\s*(?:(?:your|our|my|the|this|current|confirmed)\s+)*(?:booking|order|rental|hire)(?:\s+(?:total|price|cost))?\s+(?:remains|stays|is\s+still)(?:\s+(?:unchanged|the\s+same|set|confirmed|agreed))?(?:\s+(?:at|priced\s+at))?\s*$/i.test(segment) ||
      /\b(?:current|existing|confirmed)\s+(?:booking|order|rental|hire)\b/i.test(segment);
    // "£32 reduction from £50" refers to the current basket in an explicit
    // replacement comparison. The previous reduction still needs its own
    // Native before/after receipt, and this amount needs the current price.
    if(/^\s*(?:reduction|saving|decrease)\s+from\s*$/i.test(segment) && /\b(?:swap|swapping|replace|replacing|switch|switching)\b/i.test(text.slice(0,pos).split(/;|\n|(?<=[.!?])\s+/).at(-1)??""))bookingSubject=true;
    const currentBookingReference = /\b(?:current|existing|confirmed)\s+([^£.!?()]{0,70}?)\s+(?:booking|order)\s*\(\s*$/i.exec(segment);
    if (currentBookingReference && request.items.length === 1 && aliases([request.items[0].name, ...(request.items[0].aliases ?? [])]).some(name => ` ${name} `.includes(` ${norm(currentBookingReference[1])} `))) bookingSubject = true;
    // In “the lens pairs with the adapter, which is £10/day”, only the
    // adapter owns the amount. “with” is compatibility, not a joint price.
    const relativePriceSubject = /\b(?:pairs|paired|works|used)\s+with\s+([^£.!?]{1,90}?),?\s+which\s+(is|are|costs?)\s*$/i.exec(segment);
    const priceSubjectSegment = relativePriceSubject ? `${relativePriceSubject[1].replace(/,\s*$/, "")} ${relativePriceSubject[2]}` : segment;
    const explicitSubject = /^\s*(?:(?:the|our|my|your|an?|this|that)\s+)?(.{1,90}?)\s+(?:is|are|(?:(?:would|will)\s+)?costs?|(?:would|will)\s+be)\s*$/i.exec(priceSubjectSegment);
    let pairedItems: Array<{names:string[];quantity:number}> | undefined;
    let unresolvedPair = false;
    // Booking-total labels are a monetary scope, not an equipment identity.
    // Preserve the actual named equipment from the preceding offer sentence.
    const totalReference = explicitSubject && /^(?:(?:your|our|my|the|this|current|existing|new|updated|revised|complete|full)\s+)*(?:(?:booking|basket|order|rental|hire)\s+)?total$/i.test(explicitSubject[1]);
    if (explicitSubject && !totalReference) {
      const named = norm(explicitSubject[1].replace(/\+/g," plus "));
      const exactOffering = known.find(k => aliases(k.names).includes(norm(explicitSubject[1])));
      if (exactOffering) subject = exactOffering.names;
      // A duration-first adverb scopes the amount, not its item identity.
      // Duration validation below still reads the original text.
      const scopedNamed=named.replace(/^for\s+(?:the\s+)?\d+\s+days?\s+(?:the\s+)?/i, "");
      const datedSubject = segmentDates.matched_text ? scopedNamed.replace(norm(segmentDates.matched_text), "dates") : scopedNamed;
      bookingSubject ||= /^(?:booking|order|rental|hire)\s+(?:remains(?:\s+set)?|stays(?:\s+set)?|is\s+still\s+set)\s+(?:for|on|from)\s+dates(?:\s+as\s+(?:confirmed|agreed))?(?:\s+which)?$/i.test(datedSubject);
      const genericNamed = withoutDurationReference(named, segmentDates.matched_text ? norm(segmentDates.matched_text) : undefined)
        .replace(/^(?:new|updated|revised)\s+(?=(?:total|price|rate|daily rate)\b)/i, "")
        .replace(/^adding\s+(?=(?:it|this|that|them|these|those)\b)/i, "");
      // A dated preface such as "for your requested date on 26 November
      // (1 day), the camera rental total" is a scope, not another item.
      // Restrict this grammar to generic labels: a named alternative still
      // needs its own receipt and the date/duration are validated below.
      const dateFreeNamed = segmentDates.matched_text
        ? named.replace(norm(segmentDates.matched_text), " ").replace(/\s+/g, " ").trim() : "";
      const genericDatedTotal = request.items.length === 1 && !!segmentDates.matched_text &&
        /^for\s+(?:(?:your|the)\s+)?(?:requested|selected|booked)\s+dates?\s+(?:on|of)?\s*(?:\d+\s+days?\s+)?(?:the\s+)?(?:(?:camera|body|kit)\s+)?(?:rental|hire|booking)(?:\s+(?:total|price|cost))?$/i.test(dateFreeNamed);
      const generic = genericDatedTotal || /^(?:it|that|this|they|these|those|(?:the\s+)?(?:total|price|rate|daily rate|rental|hire|booking|order|kit|camera|body|set)(?:\s+for\s+(?:(?:the\s+)?\d+\s+days?(?:\s+(?:hire|rental|booking))?|(?:these|those|the requested)\s+dates|this\s+(?:hire|rental|booking)))?)$/i.test(genericNamed);
      const unsupportedQualifiedLens = !exactOffering && declaredLensReferences(genericNamed).find(reference=>!focalSubjects.has(reference));
      const referenceLabel=withoutDurationReference(explicitSubject[1],segmentDates.matched_text)
        .replace(/^(?:(?:one|two|three|four|\d+)\s+)?(?:extra|additional)\s+/i,"");
      const namedLensStarts=declaredLensReferences(norm(referenceLabel)).some(reference=>norm(referenceLabel).startsWith(reference)) ||
        /^\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?\s*mm\b/i.test(referenceLabel) ||
        names.some(name=>norm(referenceLabel).startsWith(`${name} `));
      if (unsupportedQualifiedLens) { subject=[unsupportedQualifiedLens]; unresolvedPair=true; }
      else if(!exactOffering && namedLensStarts && /\b\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?\s*mm\b/i.test(explicitSubject[1]) &&
        !/\b(?:and|with|plus)\b/i.test(explicitSubject[1])) {
        const label=referenceLabel;
        const lensKnown=known.filter(item=>[...focalSubjects.values()].some(names=>same(names,item.names)));
        const distinct=lensKnown.filter((item,index)=>!lensKnown.slice(0,index).some(previous=>same(previous.names,item.names)));
        const reference=priceReference(label,distinct);
        subject=reference.confident && reference.match ? reference.match.names : [norm(label)];
        unresolvedPair=!reference.confident;
      }
      else if (!generic && !bookingSubject && !exactOffering && !names.some(n => (` ${named} `).includes(` ${n} `))) subject=[named];
      if (/\b(?:and|with|plus)\b/.test(named) && !exactOffering && !names.includes(named)) {
        pairedItems=[];
        for(const part of named.split(/\b(?:and|with|plus)\b/)) {
          const match=known.find(k=>aliases(k.names).some(n=>(` ${part} `).includes(` ${n} `)));
          if(!match){unresolvedPair=true;continue;}
          const count=/^\s*(\d+|one|two|both|three|four)\s*(?:x\s*)?/.exec(part);
          const qty=count?({one:1,two:2,both:2,three:3,four:4} as Record<string,number>)[count[1]]??Number(count[1]):match.quantity??1;
          const existing=pairedItems.find(i=>same(i.names,match.names));
          if(existing)existing.quantity+=qty;else pairedItems.push({names:match.names,quantity:qty});
        }
      }
    }
    if (bookingSubject && request.items.length === 1) {
      subject = [request.items[0].name, ...(request.items[0].aliases ?? [])];
      subjectQuantity = request.items[0].quantity;
    }
    const end = pos + m[0].length;
    const nextMoney = text.slice(end).search(/£/);
    const following = text.slice(end, nextMoney < 0 ? undefined : end + nextMoney);
    const after = following.split(/(?<=[.!?])\s+|\n/)[0];
    // Support ordinary "£40/day for the FX3" ordering, without borrowing a later offer.
    const postReference = /^\s*(?:\/day|per\s+day|a\s+day)?\s+for\s+(?:the\s+)?([^,;()]+)/i.exec(after)?.[1];
    if (!bookingSubject && postReference && !/^(?:\d+[ -]+days?|(?:these|those|the requested)\s+dates)\b/i.test(postReference)) {
      const post = norm(postReference.split(/\s+(?:with|and|plus)\s+/i)[0]);
      const named = names.find(n => (` ${post} `).includes(` ${n} `));
      if (named) subject = focalSubjects.get(named) ?? [named];
    }
    const local = text.slice(Math.max(consumed, text.lastIndexOf("\n", pos)+1), pos) + m[0] + after;
    const daily = /^\s*(?:\/\s*day|per\s+day|a\s+day|daily)\b/i.test(following) || /\b(?:daily\s+(?:rate|price)|per\s+day)\s*(?:is|of|:)\s*$/i.test(text.slice(consumed,pos));
    // A one-day rental total is still tied to its actual date. Only treat a
    // one-day reference as an undated base rate when it is explicitly a rate.
    const base = /\b(?:base|usual|normally|standard)\b/i.test(local) ||
      daily && /\b(?:one[ -]day|1[ -]day)\b/i.test(local);
    const purpose = /\b(?:discount|refund|travel\s+(?:adjustment|compensation)|compensation\s+for\s+travel)\b/i.test(local) ? "adjustment"
      : /\b(?:deposit|security\s+hold)\b/i.test(local) ? "deposit"
      : /\b(?:replacement\s+(?:cost|value)|insured\s+value)\b/i.test(local) ? "replacement"
      : /\b(?:delivery|courier|postage)\b/i.test(local) ? "delivery" : "rental";
    const quoteHeader=quoteGroups.find(group=>pos>=group.start&&pos<=group.end)?.header??"";
    const dateScope = itemQuoteDateScope(segment + m[0] + after, quoteHeader, request.start_date);
    const localDays=claimedRentalDays(local),headerDays=claimedRentalDays(quoteHeader);
    const explicitDays = localDays!==null && headerDays!==null && localDays!==headerDays ? NaN : localDays??headerDays;
    const scopedDuration = dateScope.explicit && dateScope.valid ? inclusiveRentalDays(dateScope.start_date, dateScope.end_date) : null;
    const days = explicitDays !== null ? explicitDays : scopedDuration ?? duration;
    const requested = request.items.find(i => same(subject, [i.name, ...(i.aliases ?? [])]));
    const count = lastAt >= 0 ? /\b(\d+|one|two|both|three|four)\s*(?:(?:extra|additional)\s*)?(?:x\s*)?$/.exec(before.slice(0,Math.max(0,lastAt-1)).trim()) : null;
    const declaredQuantity = count ? ({one:1,two:2,both:2,three:3,four:4} as Record<string,number>)[count[1]] ?? Number(count[1]) : undefined;
    if (lastAt >= 0) subjectQuantity = declaredQuantity ?? requested?.quantity ?? 1;
    const quantity = declaredQuantity ?? requested?.quantity ?? (request.items.length && new Set(request.items.map(i=>i.quantity)).size===1 ? request.items[0].quantity : undefined);
    const amount = Number(m[1].replace(/,/g, ""));
    const breakdown=breakdowns.get(pos);
    const currentBookingTotalClaim=/\b(?:current|existing|confirmed)\s+(?:booking|order|rental|hire)\s+(?:total|price|cost)\b/i.test(
      `${text.slice(Math.max(text.lastIndexOf("\n",pos),text.lastIndexOf(";",pos))+1,pos)}${m[0]}`);
    const breakdownMembers=breakdown?.valid ? breakdown.parts.map(part=>{
      const count=/^(\d+|one|two|three|four)(?:\s+[x×]?\s*|[x×]\s*)/i.exec(part.reference);
      const match=priceReference(part.reference.slice(count?.[0].length??0),distinctKnown);
      return match.confident && match.match ? {names:match.match.names,quantity:count ? ({one:1,two:2,three:3,four:4} as Record<string,number>)[count[1].toLowerCase()]??Number(count[1]):1,amount:part.amount} : null;
    }) : [];
    const forwardGroup=breakdownMembers.length>=2 && breakdownMembers.every(Boolean) ? breakdownMembers as Array<{names:string[];quantity:number;amount:number}> : [];
    // This is the renter's spending limit, not a rental price. Ground the
    // exact number to their current message; a budget word cannot hide a quote.
    const budgetReference=/\b(?:within|inside|under|below)\s+(?:your|the stated)\s*$/i.test(segment) && /^\s*budget\b(?!\s+(?:price|rate|option|kit))/i.test(following);
    const renterBudget=[...latestRenterMessage.matchAll(/\bbudget\s*(?:(?:is|of|:|=)\s*)?£\s*(\d+(?:,\d{3})*(?:\.\d+)?)/gi)]
      .some(b=>cents(Number(b[1].replace(/,/g,"")))===cents(amount));
    if(budgetReference && renterBudget){consumed=end;continue;}
    const moneyRole = moneyRoles.get(pos);
    // A saving is never the price of an item. It needs a complete Native
    // change quote, even when a coincidental line price equals the difference.
    const replacementAdjustment = moneyRole === "reduction" || moneyRole === "increase" &&
      evidence.some(e => e.kind === "basket" && !!e.proposal?.removed_items?.length);
    const explicitBookingTotal = /\b(?:(?:your|our|my)\s+(?:(?:new|updated|revised|complete|full|combined)\s+)?(?:(?:booking|order|rental|hire)\s+)?(?:(?:new|updated|revised)\s+)?total|(?:this|current|the)\s+(?:(?:(?:new|updated|revised|complete|full|combined)\s+)?(?:booking|order|rental|hire)|(?:new|updated|revised|complete|full|combined))\s+(?:(?:new|updated|revised)\s+)?total)\b/i.test(segment);
    const conditionalTotal = /\b(?:would|could)\s+(?:bring|take|make|increase|raise)\b[^£.!?]{0,90}\btotal\b/i.test(segment);
    // A prior amount ends the local currency segment, but does not end its
    // conditional sentence: "Adding both would be £70, bringing your total
    // to £194" still describes a proposal. Never carry this across sentences.
    const sentenceBeforeAmount=text.slice(0,pos).split(/;|\n|(?<=[.!?])\s+/).at(-1) ?? "";
    const explicitTotal=explicitBookingTotal || /\b(?:the|your|our|my)\s+(?:(?:new|updated|revised|complete|full)\s+)?total\b/i.test(segment);
    const baselineTotal = conditionalTotal && /\bfrom\s*$/i.test(segment);
    const continuedConditionalTotal=!baselineTotal && explicitTotal &&
      /\b(?:(?:and|which)\s+)?(?:(?:would|could)\s+)?(?:bring(?:ing)?|tak(?:e|ing)|mak(?:e|ing)|increas(?:e|ing)|rais(?:e|ing))\b[^£.!?]{0,80}\btotal\b/i.test(segment) &&
      /\b(?:would|could)\b/i.test(sentenceBeforeAmount) && /£/.test(sentenceBeforeAmount);
    const proposalTotal = explicitBookingTotal && !baselineTotal && /\b(?:would|could)\b/i.test(segment) || conditionalTotal && !baselineTotal || continuedConditionalTotal || pendingProposalTotal && /^\s*(?:up\s+)?to\s*$/i.test(segment);
    pendingProposalTotal = baselineTotal;
    const componentAddition = pricedComponents.length > 1 && /^\s*(?:\/\s*day|per\s+day|a\s+day)?\s*\)?\s*[,–—-]?\s*(?:which\s+)?(?:bringing|taking|making)\s+(?:the\s+)?(?:addition|additions|additional cost)\s+(?:to|of)\s*$/i.test(segment);
    const group=componentAddition || proposalTotal && pricedComponents.length > 1 ? pricedComponents : quotedGroup(pos);
    // A single sentence can price a camera in parentheses and then name its
    // lens before the combined total. Resolve only explicit Native identities.
    const inlineGroup:Array<{names:string[];quantity:number}>=[];
    if(/\b(?:paired with|and|plus|with)\b/i.test(sentenceBeforeAmount) &&
      !declaredLensReferences(norm(sentenceBeforeAmount)).some(reference=>!focalSubjects.has(reference))) {
      const inline=` ${norm(sentenceBeforeAmount)} `;
      for(const item of known) if(aliases(item.names).some(name=>inline.includes(` ${name} `)) ||
        [...focalSubjects].some(([reference,native])=>inline.includes(` ${reference} `)&&same(native,item.names))) {
        if(!inlineGroup.some(previous=>same(previous.names,item.names))) {
          const nativeAlias=aliases(item.names).find(name=>inline.includes(` ${name} `));
          const count=nativeAlias ? /\b(\d+|one|two|three|four)\s*(?:x\s*)?$/.exec(inline.slice(0,inline.lastIndexOf(` ${nativeAlias} `)).trim()) : null;
          inlineGroup.push({names:item.names,quantity:count ? ({one:1,two:2,three:3,four:4} as Record<string,number>)[count[1]]??Number(count[1]):1});
        }
      }
    }
    const groupAddition=componentAddition || !baselineTotal && !proposalTotal && group.length>1 && /\b(?:add|adding)\b[^£.!?]{0,80}\b(?:both|them|these|those|all)\b/i.test(segment);
    const listedBasket=group.length>1 && itemQuoteTotalPrefix(segment);
    const inlineBasket=inlineGroup.length>1 && /^\s*total\b/i.test(following);
    const basket = !!breakdown || listedBasket || inlineBasket || replacementAdjustment || groupAddition || proposalTotal || explicitBookingTotal || !!pairedItems || bookingSubject && request.items.length > 1 || /\b(?:combined|altogether|all\s+(?:of\s+)?(?:them|items)|grand\s+total|whole\s+(?:order|booking))\b/i.test(local) || (request.items.length > 1 && /\b(?:the|booking|order)\s+(?:(?:new|updated|revised)\s+)?total\b/i.test(segment));
    const currentBookedPrice = /\b(?:current|existing|confirmed|booked|already|remains|stays)\b/i.test(segment) &&
      !/\b(?:would|could|add|adding)\b/i.test(segment);
    const additionPrice = !bookingSubject && !currentBookedPrice && /\b(?:extra|additional|another|second|third|fourth|2nd|3rd|4th)\b/i.test(segment);
    // A delta can precede its amount or follow it directly ("£40 extra").
    // Words introducing the next amount cannot reclassify this amount.
    const dateAdjustment = /\b(?:extend|extending|extension|date change|shorten|shortening)\b/i.test(segment) &&
      (moneyRole === "increase" || moneyRole === "reduction") &&
      (/\b(?:extra|additional|less|reduction|increase)\b/i.test(segment) ||
        /^\s*(?:extra|additional|less)\b/i.test(following));
    // A date-quote comparison is not another equipment price. Accept its
    // delta only when the same sentence names the exact proposed total/date,
    // the Native date proposal matches that quote, and a saved current-order
    // receipt proves the proposal's before-total and unchanged members.
    const dateChangeComparisonTail=text.slice(pos+m[0].length).split(/[;\n]|(?<=[.!?])\s+/)[0]??"";
    const labelledDateChangeDelta=/^\s*,?\s*(?:(?:which|that)\s+is\s+)?\(?\s*(?:an?\s+)?(increase|reduction|decrease)\s+of\s*$/i.exec(segment)?.[1]?.toLowerCase();
    // Gemini sometimes expresses a date-quote delta as a parenthetical
    // "(an additional £50)" after the exact quoted total. The shared money
    // parser already labels that amount as an increase; interpret it as a
    // date delta only when the exact native before/after quote below proves it.
    const parentheticalDateChangeIncrease=moneyRole==="increase"&&
      /^\s*\(\s*(?:an?\s+)?(?:additional|extra)\s*$/i.test(segment);
    const naturalLanguageDateChangeIncrease=moneyRole==="increase"&&
      /^\s*,?\s*which\s+is\s+(?:an?\s+)?(?:additional|extra)\s*$/i.test(segment);
    const differenceDateChangeDelta=/^\s*,?\s*which\s+is\s+(?:a\s+)?$/i.test(segment) &&
      /^\s*difference\s+from\s+(?:(?:the|your)\s+)?current\s+(?:(?:one|1|two|2|three|3|four|4)\s*[- ]day\s+)?(?:£\s*\d+(?:,\d{3})*(?:\.\d{1,2})?\s+)?(?:total|booking|order|rental|request|hire)\b/i.test(dateChangeComparisonTail);
    const differenceOfDateChangeDelta=/^\s*\(?\s*(?:a\s+)?difference\s+of\s*$/i.test(segment) &&
      /^\s*from\s+(?:(?:the|your)\s+)?current\b/i.test(dateChangeComparisonTail);
    const labelledCurrentBookingDelta=/^\s*from\s+(?:(?:the|your)\s+)?current\s+(?:(?:one|1|two|2|three|3|four|4)\s*[- ]day\s+)?(?:£\s*\d+(?:,\d{3})*(?:\.\d{1,2})?\s+)?(?:total|booking|order|rental|request|hire)\b/i.test(dateChangeComparisonTail);
    const dateChangeComparisonRole=labelledDateChangeDelta??(parentheticalDateChangeIncrease||naturalLanguageDateChangeIncrease?"increase":undefined)??(differenceDateChangeDelta||differenceOfDateChangeDelta?"difference":undefined);
    const dateChangeComparisonShape=!!dateChangeComparisonRole && (labelledDateChangeDelta !== undefined || parentheticalDateChangeIncrease || naturalLanguageDateChangeIncrease || differenceDateChangeDelta || differenceOfDateChangeDelta ||
      labelledCurrentBookingDelta || /^\s*from\s+(?:(?:the|your)\s+)?(?:current|existing|original)\s+(?:(?:one|1|two|2|three|3|four|4)\s*[- ]day\s+)?total\b/i.test(following));
    const comparisonClauses=text.slice(0,pos).split(/;|\n|(?<=[.!?])\s+/);
    const latestComparisonSentence=comparisonClauses.at(-1) ?? "";
    const previousComparisonSentence=comparisonClauses.at(-2) ?? "";
    const linkedDateChangeLead=/\b(?:extend\w*|extension|move\w*|change\w*|reschedul\w*)\b/i.test(previousComparisonSentence) &&
      itemQuoteDateScope(previousComparisonSentence,"",request.start_date).explicit &&
      itemQuoteDateScope(previousComparisonSentence,"",request.start_date).valid &&
      /^\s*(?:that|this)\s+(?:would|could)\s+(?:bring|take|make|set)\b/i.test(latestComparisonSentence);
    // Keep a quote and its immediately following demonstrative price sentence
    // together only when the first sentence states an explicit date change
    // and the second directly says "That/This would ...". A distant date or
    // unrelated sentence can never lend scope to a price claim.
    const comparisonSentence=linkedDateChangeLead
      ? `${previousComparisonSentence} ${latestComparisonSentence}`
      : latestComparisonSentence;
    const proposalComparisonText=comparisonSentence.replace(/\s*\(?\s*(?:an?\s+)?(?:increase|reduction|decrease)\s+of\s*$/i,"");
    const comparisonDateScope=itemQuoteDateScope(proposalComparisonText,"",request.start_date);
    const comparisonDays=claimedRentalDays(proposalComparisonText);
    const exactMembers=(left:Array<{name:string;quantity:number}>|undefined,right:Array<{name:string;quantity:number}>|undefined)=>{
      if(!left||!right||left.length!==right.length)return false;
      const remaining=[...right];
      return left.every(item=>{const index=remaining.findIndex(candidate=>same([item.name],[candidate.name])&&item.quantity===candidate.quantity);if(index<0)return false;remaining.splice(index,1);return true;});
    };
    const exactDateProposal=evidence.find(proposal=>{
        const p=proposal.date_proposal;
        if(proposal.kind!=="basket"||proposal.source!=="native_lab_date_proposal"||!p||!p.before_context_key.trim()||!p.physical_identity_key?.trim()||
          proposal.total_gbp==null||!Number.isFinite(p.base_total_gbp)||!proposal.start_date||!proposal.end_date||proposal.days==null||
          !comparisonDateScope.explicit||!comparisonDateScope.valid||comparisonDateScope.start_date!==proposal.start_date||comparisonDateScope.end_date!==proposal.end_date||
          comparisonDays!==null&&comparisonDays!==proposal.days||inclusiveRentalDays(proposal.start_date,proposal.end_date)!==proposal.days||
          !exactMembers(proposal.items,request.items.map(item=>({name:item.name,quantity:item.quantity}))))return false;
        const base=evidence.some(receipt=>receipt.kind==="basket"&&receipt.source==="lab_order_quote"&&receipt.total_gbp!=null&&
          cents(receipt.total_gbp)===cents(p.base_total_gbp)&&receipt.start_date===p.from_start_date&&receipt.end_date===p.from_end_date&&
          exactMembers(receipt.items,proposal.items));
        if(!base)return false;
        const quotedTotal=proposal.total_gbp;
        if(quotedTotal==null)return false;
        const mentionsProposedTotal=[...proposalComparisonText.matchAll(/£\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g)].some(match=>
          cents(Number(match[1].replace(/,/g,"")))===cents(quotedTotal)&&
          /\b(?:total|booking|rental|hire)\b/i.test(proposalComparisonText.slice(0,match.index)));
        if(!mentionsProposedTotal)return false;
        return true;
      });
    const verifiedDateProposalDelta=!!exactDateProposal&&dateChangeComparisonShape&&dateChangeComparisonRole!==undefined&&(()=>{
      const p=exactDateProposal.date_proposal!;
      const currentDaysText=/\b(?:the\s+)?current\s+(one|1|two|2|three|3|four|4|\d+)\s*[- ]day\b/i.exec(dateChangeComparisonTail)?.[1]?.toLowerCase();
      const currentDays=currentDaysText ? ({one:1,two:2,three:3,four:4} as Record<string,number>)[currentDaysText]??Number(currentDaysText) : null;
      if(currentDays!==null && (!p.from_start_date||!p.from_end_date||currentDays!==inclusiveRentalDays(p.from_start_date,p.from_end_date)))return false;
      const change=exactDateProposal.total_gbp!-p.base_total_gbp;
      const delta=dateChangeComparisonRole==="increase"?change:dateChangeComparisonRole==="difference"?Math.abs(change):-change;
      return delta>=0&&cents(delta)===cents(amount);
    })();
    const verifiedCurrentDateProposalTotal=!!exactDateProposal&&
      /\b(?:the|your)\s+current\s*$/i.test(segment)&&/^\s*(?:total|booking|order|rental|request|hire)\b/i.test(following)&&
      exactDateProposal.date_proposal!=null&&cents(amount)===cents(exactDateProposal.date_proposal.base_total_gbp);
    if(verifiedDateProposalDelta||verifiedCurrentDateProposalTotal){consumed=end;continue;}
    const retainedTravelAdjustment = purpose === "adjustment" &&
      /\b(?:travel\s+(?:adjustment|compensation)|compensation\s+for\s+travel)\b/i.test(local) &&
      !/\b(?:new|extra|additional)\s+(?:£\s*\d+(?:\.\d{1,2})?\s+)?(?:travel\s+(?:adjustment|compensation)|compensation\s+for\s+travel)\b/i.test(local) &&
    /\b(?:your|existing|accepted|agreed|applied|already\s+(?:applied|accepted|agreed)|including)\b/i.test(local);
    const currentSingleItemTotal=basket&&!proposalTotal&&!groupAddition&&!replacementAdjustment&&request.items.length===1;
    const candidates = evidence.filter(e => retainedTravelAdjustment
      ? e.kind === "basket" && (!!e.date_proposal || e.source === "lab_order_transaction" && !!e.travel_adjustment)
      : (!additionPrice || basket ||
      e.source !== "lab_order_quote" && e.quote_role !== "base" && e.quote_role !== "proposed_line") && !unresolvedPair && e.call_id && e.source && (dateAdjustment ? e.kind === "basket" && !!e.date_proposal : basket ?
        e.kind === "basket" && (!proposalTotal || !!e.proposal || !!e.date_proposal) && (groupAddition ? e.quote_role==="addition" : e.quote_role!=="addition") ||
        currentSingleItemTotal && !bookingSubject && e.kind==="rental" && e.quote_role!=="base" && e.quote_role!=="proposed_line" && e.quote_role!=="addition" && same(subject,e.names)
        : e.kind !== "basket" && same(subject,e.names)));
    const deliveryProven = purpose === "delivery" && !daily && !explicitBookingTotal && !/\b(?:one[ -]way|each way|per trip)\b/i.test(local) &&
      typeof verifiedDeliveryFeeGbp === "number" && Number.isFinite(verifiedDeliveryFeeGbp) &&
      Math.round(verifiedDeliveryFeeGbp * 100) === Math.round(amount * 100);
    const deliveryMentionedWithTotal = /\b(?:delivery|courier|collection)\b/i.test(sentenceBeforeAmount) &&
      /\b(?:total|overall|altogether)\b/i.test(sentenceBeforeAmount);
    const deliveryAllInTotalProven = renterAskedDeliveryTotal && deliveryMentionedWithTotal &&
      (purpose === "rental" || purpose === "delivery") && typeof verifiedDeliveryFeeGbp === "number" &&
      deliveryBaseTotals.some(base => cents(base + verifiedDeliveryFeeGbp) === cents(amount));
    const deliveryRentalSubtotalProven = renterAskedDeliveryTotal && deliveryMentionedWithTotal &&
      purpose === "rental" && /\b(?:rental|hire)\b/i.test(local) &&
      deliveryBaseTotals.some(base => cents(base) === cents(amount));
    const proven = deliveryProven || deliveryAllInTotalProven || deliveryRentalSubtotalProven || candidates.some(e => {
      const inquiryEvidence=e.quote_role==="inquiry" || e.source==="native_inquiry_basket";
      if(inquiryEvidence && (!newInquiry || bookingSubject || currentBookingTotalClaim || proposalTotal || replacementAdjustment || groupAddition))return false;
      if(retainedTravelAdjustment){
        const adjustment=e.travel_adjustment;
        if(adjustment && e.source === "lab_order_transaction") {
          if(e.total_gbp==null || !Number.isFinite(adjustment.base_total_gbp) || !Number.isFinite(adjustment.amount_gbp) ||
            !Number.isFinite(adjustment.total_gbp) || cents(adjustment.total_gbp)!==cents(e.total_gbp) ||
            cents(adjustment.base_total_gbp-adjustment.amount_gbp)!==cents(adjustment.total_gbp) ||
            adjustment.amount_gbp<=0 || !e.items || !request.items.length)return false;
          if(!request.items.every(i=>e.items!.some(q=>same([i.name,...(i.aliases??[])],[q.name])&&q.quantity===i.quantity))||e.items.length!==request.items.length)return false;
          if(e.start_date!==request.start_date || e.end_date!==request.end_date || e.days!==duration)return false;
          if(dateScope.explicit&&(!dateScope.valid||dateScope.start_date!==e.start_date||dateScope.end_date!==e.end_date))return false;
          const claimedTotal=explicitBookingTotal || moneyRole==="total";
          return cents(claimedTotal?adjustment.total_gbp:adjustment.amount_gbp)===cents(amount);
        }
        const p=e.date_proposal;
        const retained=p?.travel_compensation_gbp;
        if(!p||retained==null||p.base_travel_compensation_gbp==null||e.total_gbp==null||!e.items||!request.items.length)return false;
        if(cents(retained)!==cents(amount)||cents(p.base_travel_compensation_gbp)!==cents(retained))return false;
        const carriedIntoDateProposal=e.source==="native_lab_date_proposal"&&
          e.start_date===request.start_date&&e.end_date===request.end_date&&e.days===duration&&
          !!p.before_context_key.trim()&&!!p.physical_identity_key?.trim();
        const adjustmentMatchesCurrentDates=p.from_start_date===request.start_date&&p.from_end_date===request.end_date;
        if(!carriedIntoDateProposal&&!adjustmentMatchesCurrentDates)return false;
        if(!exactMembers(e.items,request.items.map(item=>({name:item.name,quantity:item.quantity}))))return false;
        if(dateScope.explicit&&(!dateScope.valid||dateScope.start_date!==e.start_date||dateScope.end_date!==e.end_date))return false;
        return true;
      }
      if(dateAdjustment){
        const p=e.date_proposal;
        if(purpose!=="rental")return false;
        if(declaredQuantity!=null && !request.items.every(i=>i.quantity===declaredQuantity))return false;
        if(!p || e.total_gbp==null || daily || !dateScope.valid || !e.items || e.items.length!==request.items.length)return false;
        if(!request.items.every(i=>e.items!.some(q=>same([i.name,...(i.aliases??[])],[q.name])&&q.quantity===i.quantity)))return false;
        if(request.start_date && request.start_date!==p.from_start_date && request.start_date!==e.start_date || request.end_date && request.end_date!==p.from_end_date && request.end_date!==e.end_date)return false;
        if(dateScope.start_date && dateScope.start_date!==e.start_date || dateScope.end_date && dateScope.end_date!==e.end_date || explicitDays!==null && explicitDays!==e.days)return false;
        const reduction=/\b(?:less|reduction)\b/i.test(segment+text.slice(pos+m[0].length,pos+m[0].length+24));
        const delta=reduction?p.base_total_gbp-e.total_gbp:e.total_gbp-p.base_total_gbp;
        return delta>=0&&cents(delta)===cents(amount);
      }
      if (Number.isNaN(days) || !dateScope.valid || explicitDays !== null && scopedDuration != null && days !== scopedDuration) return false;
      if (purpose === "deposit" || purpose === "delivery" || purpose === "adjustment") return false; // Other fees and discounts have no verified source here.
      if (purpose === "replacement") return e.kind === "replacement" && e.total_gbp != null && cents(e.total_gbp) === cents(amount);
      if (e.kind === "replacement") return false;
      if (e.kind === "basket") {
        if(breakdown && (!forwardGroup.length || forwardGroup.some(part=>!evidence.some(line=>line.kind==="rental" &&
          line.call_id.startsWith(`${e.call_id}:line:`) && same(part.names,line.names) && line.quantity===part.quantity &&
          line.days===e.days && line.start_date===e.start_date && line.end_date===e.end_date && line.total_gbp!=null && cents(line.total_gbp)===cents(part.amount)))))return false;
        const requestedItems=request.items.map(i=>({names:[i.name,...(i.aliases??[])],quantity:i.quantity}));
        const membersMatch=(a:Array<{names:string[];quantity:number}>,b:Array<{name:string;quantity:number}>)=>{
          const remaining=[...b];
          return a.length===b.length && a.every(c=>{const index=remaining.findIndex(i=>same(c.names,[i.name])&&c.quantity===i.quantity);if(index<0)return false;remaining.splice(index,1);return true;});
        };
        if (e.proposal) {
          if(e.proposal.removed_items?.length) {
            const proposed=e.proposal.base_items.map(i=>({names:[i.name],quantity:i.quantity}));
            for(const removed of e.proposal.removed_items) {
              const index=proposed.findIndex(i=>same(i.names,[removed.name]));
              if(index<0 || !Number.isInteger(removed.quantity) || removed.quantity<1 || removed.quantity>proposed[index].quantity)return false;
              proposed[index].quantity-=removed.quantity;
              if(!proposed[index].quantity)proposed.splice(index,1);
            }
            for(const added of e.proposal.added_items) {
              const existing=proposed.find(i=>same(i.names,[added.name]));
              if(existing)existing.quantity+=added.quantity;else proposed.push({names:[added.name],quantity:added.quantity});
            }
            if(!e.items || !membersMatch(proposed,e.items))return false;
          }
          // A proposal never certifies an already-applied total or an unrelated basket.
          const currentScopeMatches=membersMatch(requestedItems,e.proposal.base_items) ||
            replacementAdjustment && !!e.items && membersMatch(requestedItems,e.items);
          if ((!replacementAdjustment && !proposalTotal && !componentAddition && !/\b(?:would|could)\b/i.test(segment)) || !currentScopeMatches) return false;
          if(e.proposal.added_items.length>1) {
            if(!membersMatch(pairedItems??group,e.proposal.added_items) || !proposalTotal && !e.proposal.added_items.some(i=>same(subject,[i.name])))return false;
          } else {
            const added=e.proposal.added_items[0];
            if(!added)return false;
            const addedNames=[added.name,...(added.aliases??[])];
            const directlyNamed=same(subject,addedNames) && (declaredQuantity??subjectQuantity??1)===added.quantity;
            const previouslyQuoted=pricedComponents.some(c=>same(c.names,addedNames) && c.quantity===added.quantity);
            // A savings amount can follow the proposed total in the same
            // sentence. Its local money clause ("which is £32 less") has no
            // item name, so bind it to the explicitly named swap and its
            // verified before/after basket instead of inheriting a random noun.
            const sentence=` ${norm(sentenceBeforeAmount)} `;
            const namesItem=(name:string)=>aliases([name]).some(alias=>alias && sentence.includes(` ${alias} `));
            const explicitSingleSwap=replacementAdjustment && added.quantity===1 && e.proposal.removed_items?.length===1 &&
              e.proposal.removed_items[0].quantity===1 && namesItem(added.name) && namesItem(e.proposal.removed_items[0].name);
            if (proposalTotal && !e.proposal.removed_items?.length) {
              // The exact Native proposal already proves the whole amended
              // basket and its total. Requiring the total sentence's inherited
              // item label to equal the added line incorrectly rejects normal
              // phrasing like "adding the lens would bring your total to £69".
              if (!e.proposal.added_items.length || !e.items?.length) return false;
              const namesAddition=/\b(?:extra|additional|another|add(?:ing|ed)?|includ(?:e|ing))\b/i.test(sentenceBeforeAmount+segment);
              if (namesAddition && !same(subject, addedNames)) return false;
              // But when that inherited label explicitly names the addition,
              // keep its quantity tied to the quoted change ("two extra" must
              // not borrow a one-unit proposal total).
              if (same(subject, addedNames) && (declaredQuantity ?? subjectQuantity ?? 1) !== added.quantity) return false;
            } else if(e.proposal.removed_items?.length && (proposalTotal || replacementAdjustment) ? !directlyNamed && !previouslyQuoted && !explicitSingleSwap : !directlyNamed)return false;
          }
        }
        // A new inquiry quote proves its explicitly named alternative basket,
        // never the current booking, a confirmed amendment or an implied set.
        // A quote explicitly sourced for this new inquiry may support its
        // exact current total. The same quote must never be borrowed as a
        // current booking, a changed basket, or an implied addition.
        const claimed=breakdown ? forwardGroup : pairedItems??(e.quote_role==="inquiry" ? inlineBasket ? inlineGroup : group : groupAddition ? group : e.proposal ? e.items?.map(i=>({names:[i.name],quantity:i.quantity}))??[] : requestedItems);
        if(!claimed.length || !e.items?.length || !membersMatch(claimed,e.items))return false;
      }
      // An extension's full total may follow its marginal price within the
      // same conditional sentence. Carry that sentence's explicit period,
      // never a date from an unrelated earlier sentence or quote.
      const effectiveScope=e.date_proposal && continuedConditionalTotal ? claimDateScope(sentenceBeforeAmount,request.start_date) : dateScope;
      if(!effectiveScope.valid)return false;
      // A duration equal to the current booking's duration still describes
      // that booking's dates unless the reply explicitly supplies other dates.
      // A different duration can describe a separate, undated comparison.
      const useRequestDates = explicitDays === null || explicitDays === duration;
      const start = effectiveScope.start_date ?? (useRequestDates ? request.start_date : undefined);
      const end = effectiveScope.end_date ?? (useRequestDates ? request.end_date : undefined);
      if (!base && ((start && e.start_date && e.start_date !== start) || (end && e.end_date && e.end_date !== end))) return false;
      if (daily && base) return e.base_rate_gbp != null && cents(e.base_rate_gbp) === cents(amount);
      const effectiveDays=effectiveScope.explicit ? inclusiveRentalDays(effectiveScope.start_date,effectiveScope.end_date) : days;
      if(explicitDays!==null && effectiveDays!=null && explicitDays!==effectiveDays)return false;
      if (effectiveDays != null && e.days !== effectiveDays) return false;
      if ((declaredQuantity != null || !daily) && quantity != null && e.kind !== "basket" && e.quantity !== quantity) return false;
      if (replacementAdjustment) {
        if (daily || purpose !== "rental" || !e.proposal?.removed_items?.length ||
          !Number.isFinite(e.proposal.base_total_gbp) || !Number.isFinite(e.total_gbp)) return false;
        const delta = moneyRole === "reduction" ? e.proposal.base_total_gbp! - e.total_gbp! : e.total_gbp! - e.proposal.base_total_gbp!;
        return delta >= 0 && cents(delta) === cents(amount);
      }
      const perUnit = /\b(?:each|per\s+(?:unit|camera|item))\b/i.test(local);
      const groupDaily = daily && !perUnit && (declaredQuantity != null || /\b(?:both|all\s+(?:cameras|items))\b/i.test(local));
      const expected = daily ? (e.daily_rate_gbp != null ? e.daily_rate_gbp * (groupDaily ? quantity ?? 1 : 1) : undefined)
        : (perUnit && e.kind === "rental" && e.quantity && e.total_gbp != null ? e.total_gbp/e.quantity : e.total_gbp);
      return expected != null && cents(expected) === cents(amount);
    });
    if (proven && !bookingSubject && !basket && !daily && purpose === "rental") {
      const component = { names: [...subject], quantity: declaredQuantity ?? subjectQuantity ?? quantity ?? 1 };
      if (!pricedComponents.some(item => same(item.names, component.names))) pricedComponents.push(component);
    }
    if (!proven) failures.push(`No matching ${purpose} ${daily ? "daily rate" : "total"} receipt for £${m[1]} (${subject.join(" / ") || "unresolved item"}; duration and quantity must agree)`);
    consumed = end;
  }
  return failures;
}
