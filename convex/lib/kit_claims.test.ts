import { renterItemNames } from "./renter_item_names";
import { describe, expect, it } from "vitest";
import { assessIncludedKitAnswer, explicitListingIncludedContents, unsupportedKitClaims } from "./kit_claims";
const kit = { names: ["Sony A7 V"], contents: ["Sony A7 V", "NP-FZ100 batteries", "256GB card"] };
describe("source-backed explicit kit inclusion answers", () => {
 const evidence = [{ names: ["BMPCC 6K Pro"], contents: ["1× 2TB SSD", "5× NP-F570 batteries"], requested_item: true, source: "owner-confirmed kit contents", recorded_at: Date.now() }];
 it("passes a complete answer grounded in the selected kit manifest", () => {
  expect(assessIncludedKitAnswer("Does this kit include a 1TB or 2TB SSD?", "This kit includes one 2TB SSD.", evidence)?.status).toBe("pass");
 });
 it("fails a conflicting capacity or an answer that omits the requested capacity", () => {
  expect(assessIncludedKitAnswer("Does this kit include a 1TB or 2TB SSD?", "It includes a 1TB SSD.", evidence)?.status).toBe("fail");
  expect(assessIncludedKitAnswer("Does this kit include a 1TB or 2TB SSD?", "Yes, it includes an SSD.", evidence)?.status).toBe("fail");
 });
 it("does not assess unsupported or non-inclusion specification questions", () => {
  expect(assessIncludedKitAnswer("Does the camera autofocus?", "Yes, it does.", evidence)).toBeNull();
  expect(assessIncludedKitAnswer("Does this kit include an SSD?", "Yes, a 2TB SSD.", [{...evidence[0], source: undefined}])).toBeNull();
 });
 it("scopes a count question to the named accessory when the renter asks about multiple components", () => {
  const fullFrame = [{
   names: ["BMPCC 6K Full Frame"],
   contents: ["5× NP-F570 batteries", "1× Lexar Professional 1TB CFexpress Type B card"],
   requested_item: true,
   source: "owner-confirmed kit contents",
   recorded_at: Date.now(),
  }];
  const answer = "Yes, it includes a 1TB Lexar Professional CFexpress Type B card, and comes with 5 NP-F570 batteries and a charger.";
  expect(assessIncludedKitAnswer(
   "Does the BMPCC 6K Full Frame come with a CFexpress card, and how many batteries are included?",
   answer,
   fullFrame,
  )?.status).toBe("pass");
  expect(assessIncludedKitAnswer(
   "How many NP-F570 batteries are included, and what CFexpress Type B card comes with the Full Frame?",
   answer,
   fullFrame,
  )?.status).toBe("pass");
 });
});
it("binds a demonstrative kit reference to the immediately named addition, not the existing booking",()=>{
 const existing={names:["BMPCC 6K Full Frame"],contents:["1× 1TB CFexpress card","5× NP-F570 batteries"],booked_camera:true};
 const addition={names:["BMPCC 6K Pro"],contents:["1x BMPCC 6K Pro","5× NP-F570 batteries","1× 2TB SSD","1× camera cage","1× hard carrying case"],kind:"camera"};
 const answer="Adding the BMPCC 6K Pro (Option 1) for 12 December is available. This kit includes the BMPCC 6K Pro body, 5× NP-F570 batteries, a 2TB SSD, camera cage, and hard carry case.";
 expect(unsupportedKitClaims(answer,[existing,addition],["BMPCC 6K Full Frame"])).toEqual([]);
 expect(unsupportedKitClaims(answer.replace("2TB SSD","4TB SSD"),[existing,addition],["BMPCC 6K Full Frame"])).not.toEqual([]);
});
it("attributes a removed kit's components to the single selected item rather than the proposed replacement",()=>{
 const original={names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries","Tilta cage","1× EF-to-L mount adapter"],booked_camera:true};
 const alternative={names:["Sony A7 III"],contents:["3× Sony NP-FZ100 batteries"],kind:"camera"};
 const text="I'd recommend the Sony A7 III. Replacing the BMPCC would also remove its included kit (such as the EF-to-L mount adapter, Tilta cage, and NP-F570 batteries).";
 expect(unsupportedKitClaims(text,[original,alternative],["BMPCC 6K Full Frame"])).toEqual([]);
 expect(unsupportedKitClaims(text.replace("Tilta cage","DJI microphone"),[original,alternative],["BMPCC 6K Full Frame"])).not.toEqual([]);
 expect(unsupportedKitClaims(text.replace("BMPCC","Sony FX3"),[original,alternative],["BMPCC 6K Full Frame"])).not.toEqual([]);
});
describe("inclusion owner scopes in actual booked-kit replies", () => {
 const camera={names:renterItemNames("BMPCC 6K Full Frame"),contents:["Canon EF-to-L mount adapter"],booked_camera:true};
 const lens={names:["Canon EF 16-35mm f2.8"],contents:["Canon EF 16-35mm f2.8"]};
 const adapter={names:["EF to L mount"],contents:["EF to L mount"]};
 const evidence=[camera,lens,adapter];
 const reply="I checked our stock for 20 to 21 October, and we only have 1 EF-to-L mount adapter in total, which is already included with your booked Blackmagic 6K Full Frame kit. Because of that capacity limit, we aren't able to add a second EF-to-L adapter to the basket. Your booking remains unchanged with the 1 included adapter at £124 for the 2 days.";
 it("accepts the live refusal's relative clause and possessive booking follow-up",()=>expect(unsupportedKitClaims(reply,evidence)).toEqual([]));
 it("attributes an alternative's mount to the booked kit, not to the lens",()=>{
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your kit.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included with the Blackmagic 6K Full Frame kit.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included as part of your confirmed Blackmagic 6K Full Frame kit.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Your booked kit comes with 1 EF-to-L adapter.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Your booked kit comes with 2 EF-to-L adapters.",evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Your booked kit comes with 1 EF-to-L adapter.",[{...camera,booked_camera:false}])).not.toEqual([]);
  expect(unsupportedKitClaims("Your booked kit comes with an EF-to-L adapter.",[{...camera,contents:["2 EF-to-L adapters"]}])).toEqual([]);
  expect(unsupportedKitClaims("Your booked kit comes with 1 EF-to-L adapter.",[{...camera,contents:["EF-to-L adapters"]}])).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your setup.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("As an alternative, I have the Canon EF 16-35mm f2.8 available for 20 to 21 October (which works with the EF to L mount adapter included in your set).",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your camera set.",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the PL-to-L adapter included in your set.",evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your set of filters.",evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your lens set.",evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your set.",[{...camera,booked_camera:false,booked_item:false},lens])).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the PL-to-L adapter included in your setup.",evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included in your camera lens.",evidence)).not.toEqual([]);
 });
 it("uses confirmed item kind for a booked lens rather than borrowing camera contents",()=>{
  const bookedLens={...lens,kind:"lens",booked_item:true,contents:["case"]};
  expect(unsupportedKitClaims("Your lens comes with a case.",[camera,bookedLens])).toEqual([]);
  expect(unsupportedKitClaims("Your lens comes with an EF-to-L adapter.",[camera,bookedLens])).not.toEqual([]);
  expect(unsupportedKitClaims("Your lens comes with a case.",[camera,{...bookedLens,booked_item:false}])).not.toEqual([]);
  expect(unsupportedKitClaims("Your lens comes with a case.",[camera,{...bookedLens,booked_item:"true" as any}])).not.toEqual([]);
 });
 it("does not authorize unbooked cameras, another camera's adapter, or extra quantities",()=>{
  expect(unsupportedKitClaims(reply,[{...camera,booked_camera:false},lens,adapter])).not.toEqual([]);
  expect(unsupportedKitClaims(reply.replaceAll("EF-to-L","PL-to-L"),evidence)).not.toEqual([]);
  expect(unsupportedKitClaims(reply.replace("1 included adapter","2 included adapters"),evidence)).not.toEqual([]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 fits the EF-to-L adapter included with your booked Sony FX3 kit.",[...evidence,{names:["Sony FX3"],contents:["PL-to-E adapter"],booked_camera:true}])).not.toEqual([]);
 });
 it("retains subsequent component claims and does not borrow an alternative's kit facts",()=>{
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 includes an EF-to-L adapter included with your camera and a charger.",evidence).map(f=>f.content)).toEqual(["charger"]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 uses the EF-to-L adapter included with your camera kit with 2 PL-to-L adapters.",evidence).map(f=>f.content)).toEqual(["adapter"]);
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 includes the Blackmagic 6K Full Frame adapter.",evidence)).not.toEqual([]);
 });
});
describe("an alternative lens using the booked camera's supplied adapter",()=>{
 const camera={names:["BMPCC 6K Full Frame"],contents:["Canon EF-to-L mount adapter"],booked_camera:true};
 const lens={names:["Canon EF 16-35mm f2.8"],contents:["Canon EF 16-35mm f2.8"]};
 const text="As a compatible alternative, I have the Canon EF 16-35mm f2.8 available for 20 to 21 October (which fits right onto the EF-to-L adapter included with your camera).";
 it("attributes the expressly booked-camera component separately from the named alternative",()=>expect(unsupportedKitClaims(text,[camera,lens])).toEqual([]));
 it("requires an actual booked camera, correct mount pair and unambiguous camera record",()=>{
  expect(unsupportedKitClaims(text,[{...camera,booked_camera:false},lens])).toHaveLength(1);
  expect(unsupportedKitClaims(text.replace("EF-to-L adapter","PL-to-L adapter"),[camera,lens])).toHaveLength(1);
  expect(unsupportedKitClaims(text.replace("EF-to-L adapter","EF-to-E adapter"),[camera,lens])).toHaveLength(1);
  expect(unsupportedKitClaims(text,[camera,lens,{names:["Sony FX3"],contents:["PL-to-E adapter"],booked_camera:true}])).toHaveLength(1);
  expect(unsupportedKitClaims(text.replace("your camera","the lens"),[camera,lens])).toHaveLength(1);
 });
 it("keeps other alternative-kit components separate",()=>{
  expect(unsupportedKitClaims("Canon EF 16-35mm f2.8 includes a case and an EF-to-L adapter included with your camera.",[camera,lens]).map(f=>f.content)).toEqual(["case"]);
 });
 it("resolves the camera only when native owner kinds identify one confirmed camera",()=>{
  const reply=text.replace("your camera","the camera");
  const typedLens={...lens,kind:"lens"};
  expect(unsupportedKitClaims(reply,[camera,typedLens])).toEqual([]);
  for(const owners of [[camera,lens],[{...camera,booked_camera:false,kind:"camera"},typedLens],[camera,typedLens,{names:["Sony FX3"],contents:["case"],kind:"camera"}],[camera,typedLens,{names:["Sony FX3"],contents:["EF-to-L adapter"],booked_camera:true}]])
   expect(unsupportedKitClaims(reply,owners)).not.toEqual([]);
  for(const wrong of [reply.replace("EF-to-L","PL-to-L"),reply.replace("the EF-to-L adapter","2 EF-to-L adapters")])
   expect(unsupportedKitClaims(wrong,[camera,typedLens])).not.toEqual([]);
 });
});
describe("per-item included-content claims", () => {
  it("checks the actual multiline inclusion list instead of only its empty heading", () => {
    const text = "Sony A7 V is available.\n\nThe kit includes:\n- NP-FZ100 batteries (plus charger)\n- 256GB card\n\nLet me know if you would like it.";
    expect(unsupportedKitClaims(text, [kit]).map(f => f.content)).toEqual(["charger"]);
    expect(unsupportedKitClaims(text.replace("includes:\n", "includes:\n\n"), [kit]).map(f => f.content)).toEqual(["charger"]);
    expect(unsupportedKitClaims(text.replace(" (plus charger)", ""), [kit])).toEqual([]);
  });
  it("rejects an unlisted charger even though batteries and a card are known", () => {
    expect(unsupportedKitClaims("Sony A7 V is £110. That includes the body, batteries, charger, and a 256GB card.", [kit]).map(f => f.content)).toEqual(["charger"]);
  });
  it("also checks contents stated before the word included", () => {
    expect(unsupportedKitClaims("Sony A7 V charger included at no extra cost.", [kit]).map(f => f.content)).toEqual(["charger"]);
  });
  it("accepts actual included contents and preserves negative qualifications", () => {
    expect(unsupportedKitClaims("Sony A7 V comes with batteries and a card, but not a charger.", [kit])).toEqual([]);
    expect(unsupportedKitClaims("Sony A7 V does not include a charger.", [kit])).toEqual([]);
  });
  it("does not borrow a different model's inclusions", () => {
    const other = { names: ["Sony FX3"], contents: ["charger"] };
    expect(unsupportedKitClaims("Sony A7 V includes a charger.", [kit, other]).map(f => f.content)).toEqual(["charger"]);
  });
  it("requires the recorded battery type and individual count", () => {
    const bm = { names: ["Blackmagic 6K Full Frame"], contents: ["5 × NP-F570 batteries", "1 × 1TB CFexpress Type B card"] };
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes five NP-F570 batteries and a 1TB CFexpress Type B card.", [bm])).toEqual([]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes 5 × NP-F570 batteries and 1 × 1TB CF Express B card.", [bm])).toEqual([]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes six NP-F570 batteries.", [bm]).map(f => f.content)).toEqual(["battery"]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes three NP-F570 batteries.", [bm]).map(f => f.content)).toEqual(["battery"]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes five LP-E6NH batteries.", [bm]).map(f => f.content)).toEqual(["battery"]);
  });
  it("does not infer individual batteries from ambiguous sets", () => {
    const sony = { names: ["Sony FX3"], contents: ["Sony NP-FZ100 batteries 2x sets"] };
    expect(unsupportedKitClaims("Sony FX3 includes two NP-FZ100 batteries.", [sony]).map(f => f.content)).toEqual(["battery"]);
    expect(unsupportedKitClaims("Sony FX3 includes NP-FZ100 batteries.", [sony])).toEqual([]);
  });
  it("checks storage interface, capacity and count without adding duplicate descriptions", () => {
    const bm = { names: ["Blackmagic 6K Full Frame"], contents: ["1 × 1TB CFexpress Type B card", "CFexpress Type B card"] };
    for (const contents of ["a 1TB CFast card", "a 1TB CFexpress Type A card", "a 2TB CFexpress Type B card", "two CFexpress Type B cards"]) {
      expect(unsupportedKitClaims(`Blackmagic 6K Full Frame includes ${contents}.`, [bm]).map(f => f.content)).toEqual(["card"]);
    }
  });
  it("does not combine attributes from different supplied cards", () => {
    const mixed = { names: ["Sony FX3"], contents: ["1 × 256GB CFexpress Type A card", "1 × 1TB SD card"] };
    expect(unsupportedKitClaims("Sony FX3 includes a 1TB CFexpress Type A card.", [mixed]).map(f => f.content)).toEqual(["card"]);
    expect(unsupportedKitClaims("Sony FX3 includes a 256GB CFexpress Type A card and a 1TB SD card.", [mixed])).toEqual([]);
  });
  it("attributes Roman numeral model names exactly", () => {
    const older = { names: ["Sony A7 II"], contents: ["NP-FW50 batteries"] };
    const newer = { names: ["Sony A7 III"], contents: ["NP-FZ100 batteries"] };
    expect(unsupportedKitClaims("Sony A7 III includes NP-FZ100 batteries.", [older, newer])).toEqual([]);
    expect(unsupportedKitClaims("Sony A7 II includes NP-FZ100 batteries.", [older, newer]).map(f => f.content)).toEqual(["battery"]);
    expect(unsupportedKitClaims("The A7 III kit includes NP-FZ100 batteries.", [older, newer])).toEqual([]);
    expect(unsupportedKitClaims("The A7 II kit includes NP-FZ100 batteries.", [older, newer]).map(f => f.content)).toEqual(["battery"]);
    expect(unsupportedKitClaims("The A7S III kit includes NP-FZ100 batteries.", [older, newer])).not.toEqual([]);
  });
  it("preserves actual-kit clarification without treating excluded types as inclusions", () => {
    const bm = { names: ["Blackmagic 6K Full Frame"], contents: ["5 × NP-F570 batteries", "1 × 1TB CFexpress Type B card"] };
    const text = "Blackmagic 6K Full Frame comes with 5x NP-F570 batteries (the native battery type for this camera, not LP-E6) and 1x 1TB CFexpress Type B card (the 6K FF uses CFexpress Type B rather than CFast).";
    expect(unsupportedKitClaims(text, [bm])).toEqual([]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes a 1TB CFexpress Type B card, not a 2TB CFast card.", [bm])).toEqual([]);
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame includes a 2TB CFast card, not a 1TB CFexpress Type B card.", [bm]).map(f => f.content)).toEqual(["card"]);
  });
});


describe("established camera identity aliases in mixed kits", () => {
  const ff = { names: renterItemNames("BMPCC 6K Full Frame"), contents: ["NP-F570 batteries 5x", "1x 1TB CFexpress Type B card", "Canon EF-to-L mount adapter"] };
  const pro = { names: renterItemNames("BMPCC 6K Pro"), contents: ["5x NP-F570 battery", "1x 1TB SSD", "1x camera cage"] };
  it("accepts the actual Full Frame shorthand with several other kits in context", () => {
    expect(unsupportedKitClaims("That exact Blackmagic 6K Full Frame kit comes with 5x NP-F570 batteries, a 1TB CFexpress Type B card, and a Canon EF-to-L mount adapter.", [ff, pro])).toEqual([]);
  });
  it("keeps the two camera variants' storage and accessories separate", () => {
    expect(unsupportedKitClaims("Blackmagic 6K Full Frame comes with a 1TB SSD and a camera cage.", [ff, pro])).not.toEqual([]);
    expect(unsupportedKitClaims("Blackmagic 6K Pro includes a 1TB CFexpress Type B card.", [ff, pro])).not.toEqual([]);
  });
  it("switches from a named Pro to the shortened Full Frame subject in the actual live reply", () => {
    const reply = "The Blackmagic Pocket Cinema Camera 6K Pro kit is available. Both cameras can go out with five native NP-F570 batteries each. For storage, the 6K Full Frame kit includes a 1TB CFexpress Type B card.";
    expect(unsupportedKitClaims(reply, [ff, pro], ["BMPCC 6K Full Frame"])).toEqual([]);
    expect(unsupportedKitClaims(reply, [{...ff,names:["BMPCC 6K Full Frame"]},{...pro,names:["BMPCC 6K Pro"]}], ["BMPCC 6K Full Frame"])).toEqual([]);
    expect(unsupportedKitClaims(reply.replace("the 6K Full Frame kit", "the 6K Pro kit"), [ff, pro]).map(f=>f.content)).toEqual(["card"]);
    expect(unsupportedKitClaims(reply.replace("1TB CFexpress Type B", "2TB CFexpress Type B"), [ff, pro]).map(f=>f.content)).toEqual(["card"]);
  });
  it("never expands a comparison model from advertising prose", () => {
    const advertising = "BMPCC 6K Full Frame Set (like Canon R5C / Sony FX3)";
    expect(renterItemNames(advertising)).toEqual([advertising]);
    expect(renterItemNames("BMPCC 6K Full Frame")).not.toContain("Blackmagic 6K Pro");
    expect(renterItemNames("BMPCC 6K Full Frame")).not.toContain("6K Pro");
    expect(renterItemNames(advertising)).not.toContain("6K Full Frame");
  });
});

it("seeds this-kit references from the selected request instead of unrelated alternatives", () => {
  const ff = { names: renterItemNames("BMPCC 6K Full Frame"), contents: ["NP-F570 batteries 5x", "1x 1TB CFexpress Type B card", "Canon EF-to-L mount adapter"] };
  const sony = { names: ["Sony A7 V"], contents: ["NP-FZ100 batteries", "256GB card"] };
  const text = "For this kit, our records include 5x NP-F570 batteries and 1x 1TB CFexpress Type B card (along with a Canon EF-to-L mount adapter).";
  expect(unsupportedKitClaims(text, [ff, sony], ["BMPCC 6K Full Frame"])).toEqual([]);
  expect(unsupportedKitClaims(text, [ff, sony])).not.toEqual([]);
  expect(unsupportedKitClaims("This kit includes NP-FZ100 batteries.", [ff, sony], ["BMPCC 6K Full Frame"])).not.toEqual([]);
});
it("keeps built-in ND out of the physical accessory check", () => {
  const pro = { names: renterItemNames("BMPCC 6K Pro"), contents: ["5x NP-F570 batteries", "1TB SSD", "camera cage"] };
  expect(unsupportedKitClaims("Blackmagic 6K Pro comes with NP-F570 batteries, a 1TB SSD and a camera cage (native EF, built-in ND filters).", [pro])).toEqual([]);
  expect(unsupportedKitClaims("Blackmagic 6K Pro comes with an external ND filter.", [pro])).not.toEqual([]);
});
it("checks set counts without treating sets as individual batteries",()=>{
 const e=[{names:["Sony A7 II"],contents:["Sony NP-FW50 batteries 2x sets","256GB card"]}];
 expect(unsupportedKitClaims("The Sony A7 II includes two sets of NP-FW50 batteries and a 256GB card.",e)).toEqual([]);
 expect(unsupportedKitClaims("The Sony A7 II includes three sets of NP-FW50 batteries.",e)).toHaveLength(1);
 expect(unsupportedKitClaims("The Sony A7 II includes two NP-FW50 batteries.",e)).toHaveLength(1);
 expect(unsupportedKitClaims("The Sony A7 II includes a 256GB SD card.",e)).toHaveLength(1);
});

describe("paid additions in the current booking are separate from original kit contents",()=>{
 const camera={names:renterItemNames("BMPCC 6K Full Frame"),contents:["Canon EF 24-105mm lens","EF to L mount"],booked_camera:true};
 const names=["BMPCC 6K Full Frame","Blazar Remus 100mm","PL → L adapter"];
 const text="I've added the Blazar Remus 100mm anamorphic lens and the PL to L mount adapter to your booking. Your booking for 20 to 21 October now includes the Blackmagic 6K Full Frame kit with the Canon EF 24-105mm lens, the Blazar Remus 100mm lens, and the PL to L mount adapter, bringing the total to £194.";
 it("accepts the actual model's complete current-booking contents from native order evidence",()=>expect(unsupportedKitClaims(text,[camera],[names[0]],names)).toEqual([]));
 it("requires the adapter to exist in the current booking",()=>{
  expect(unsupportedKitClaims(text,[camera],[names[0]],names.slice(0,2))).not.toEqual([]);
  expect(unsupportedKitClaims(text,[camera],[names[0]])).not.toEqual([]);
 });
 it("does not transfer a paid adapter into camera-kit or lens contents",()=>{
  for(const reply of ["Your Blackmagic 6K Full Frame kit includes the PL to L mount adapter.","Your booking includes the Blackmagic 6K Full Frame kit, which includes the PL to L mount adapter.","Your booking includes a PL to L mount adapter included with your Blackmagic 6K Full Frame kit.",text.replace("PL to L mount adapter, bringing","PL to EF mount adapter, bringing")]) expect(unsupportedKitClaims(reply,[camera],[names[0]],names),reply).not.toEqual([]);
 });
});

describe("updated setup refers to the current booking",()=>{
 const camera={names:renterItemNames("BMPCC 6K Full Frame"),contents:["Canon EF 24-105mm lens","EF to L mount"],booked_camera:true};
 const names=["BMPCC 6K Full Frame","Blazar Remus 100mm","PL → L adapter"];
 const captured="I've added the Blazar Remus 100mm and the PL to L mount adapter to your booking. Your updated setup now includes the Blackmagic 6K Full Frame kit, the Remus 100mm, and the adapter for 20–21 October, bringing the total to £194.";
 it("accepts the exact captured bot confirmation using the Native current basket",()=>expect(unsupportedKitClaims(captured,[camera],[names[0]],names)).toEqual([]));
 it("requires the named added adapter to exist in the current basket",()=>{
  const named=captured.replace("the adapter for","the PL to L mount adapter for");
  expect(unsupportedKitClaims(named,[camera],[names[0]],names.slice(0,2))).not.toEqual([]);
  expect(unsupportedKitClaims(named,[camera],[names[0]])).not.toEqual([]);
 });
 it("retains original camera-kit and nested ownership boundaries",()=>{
  for(const text of ["Your updated camera setup includes a PL to L mount adapter.","Your updated setup includes the Blackmagic 6K Full Frame kit, which includes a PL to L mount adapter.","Your updated setup includes a PL to L mount adapter included with your camera kit."]){
   expect(unsupportedKitClaims(text,[camera],[names[0]],names),text).not.toEqual([]);
  }
 });
});

describe("verification questions do not assert supplied contents", () => {
 it("treats a direct question separately from following affirmative contents",()=>{
  const evidence=[{names:["Sony FX3"],contents:[]}];
  expect(unsupportedKitClaims("Does the Sony FX3 include a 1TB CFexpress Type B card?",evidence)).toEqual([]);
  expect(unsupportedKitClaims("Does the Sony FX3 include a card? Sony FX3 includes a 1TB CFexpress Type B card.",evidence)).toHaveLength(1);
 });
 const evidence=[{names:["BMPCC 6K Pro"],contents:["5x NP-F570 batteries"]}];
 const check=(text:string)=>unsupportedKitClaims(text,evidence,["BMPCC 6K Pro"]);
 it("permits the captured uncertainty about card/SSD contents",()=>{
  expect(check("Supplied storage isn't confirmed in the inventory record for this listing, so I would need to confirm whether a card/SSD is included with that set.")).toEqual([]);
  expect(check("While the listing title notes an SSD, our verified inventory records don't currently confirm the specific drive model or capacity included in the box, so I will check the exact storage details for you rather than guess.")).toEqual([]);
 });
 it("still validates affirmative contents outside the question",()=>{
  for(const text of ["Our records don't confirm the card included, but the kit includes an SSD.","Our records don't confirm the card included and the kit includes an SSD.","I confirmed that a card/SSD is included.","I need to confirm whether a card is included, but the kit includes an SSD.","I need to confirm whether a card is included and the kit includes an SSD.","The kit includes an SSD; I need to confirm whether a card is included."])
   expect(check(text),text).not.toEqual([]);
 });
});

describe("included components do not take ownership of their parent kit",()=>{
 const camera={names:renterItemNames("BMPCC 6K Full Frame"),contents:["1TB CFexpress Type B card","5x NP-F570 batteries","Canon EF 24-105mm f4","EF to L mount adapter"]};
 const components=[{names:["Canon EF 24-105mm f4"],contents:[]},{names:["EF to L mount"],contents:[]},{names:["NP-F570 batteries"],contents:[]}];
 const text="Yes, the Blackmagic 6K Full Frame can record DCI 4K internally at up to 60 fps in Blackmagic RAW using the windowed sensor crop.\n\nFor media, the kit includes a 1TB CFexpress Type B card, along with 5x NP-F570 batteries, the Canon EF 24-105mm f/4 lens, and the EF to L mount adapter.";
 it("uses the named camera's contents across the generic kit sentence",()=>{
  expect(unsupportedKitClaims(text,[camera,...components])).toEqual([]);
  expect(unsupportedKitClaims(text.replace("5x NP-F570","6x NP-F570"),[camera,...components])).not.toEqual([]);
  expect(unsupportedKitClaims(text,[{...camera,contents:camera.contents.filter(c=>!c.includes("CFexpress"))},...components])).not.toEqual([]);
 });
 it("does not lend the camera contents to a separately named lens",()=>{
  expect(unsupportedKitClaims("Blackmagic 6K Full Frame is the camera. Canon EF 24-105mm f4 includes a 1TB CFexpress Type B card.",[camera,...components])).not.toEqual([]);
 });
});

describe("replacement proposals retain the replacement kit as the subject", () => {
 const oldKit={names:renterItemNames("BMPCC 6K Full Frame"),contents:["5 × NP-F570 batteries","1TB CFexpress Type B card"]};
 const sony={names:renterItemNames("Sony A7 III"),contents:["3 × Sony NP-FZ100 batteries","2× 128GB SD cards","Sony dual battery charger"]};
 const fx3={names:["Sony FX3"],contents:["3 × Sony NP-FZ100 batteries"]};
 const text="I'd recommend our Sony A7 III instead. Replacing the BMPCC 6K Full Frame with the A7 III body kit would bring the total to £18. The kit comes with 3× NP-FZ100 batteries, a dual charger, and 2× 128GB SD cards.";
 it("checks the captured follow-up against the proposed kit",()=>expect(unsupportedKitClaims(text,[oldKit,sony],oldKit.names)).toEqual([]));
 it("binds a kit to its uniquely identified camera body when listed first",()=>{
  const camera={...sony,kind:"camera"};
  const captured="The kit includes the Sony A7 III body, 3× Sony NP-FZ100 batteries, a dual battery charger, and 2× 128GB SD cards.";
  expect(unsupportedKitClaims(captured,[{...oldKit,kind:"camera"},camera],["BMPCC 6K Full Frame"])).toEqual([]);
  expect(unsupportedKitClaims(captured.replace("3× Sony NP-FZ100", "5× NP-F570"),[oldKit,camera],["BMPCC 6K Full Frame"])).not.toEqual([]);
  expect(unsupportedKitClaims(captured,[oldKit,{...camera,kind:undefined}],["BMPCC 6K Full Frame"])).not.toEqual([]);
 });
 it("resolves the abbreviated source only against the uniquely selected kit",()=>{
  const abbreviated=text.replace("BMPCC 6K Full Frame with", "BMPCC 6K with");
  expect(unsupportedKitClaims(abbreviated,[oldKit,sony],["BMPCC 6K Full Frame"])).toEqual([]);
 });
 it("still rejects incorrect contents and unclear replacement choices",()=>{
  expect(unsupportedKitClaims(text.replace("3× NP-FZ100","5× NP-F570"),[oldKit,sony],oldKit.names)).not.toEqual([]);
  expect(unsupportedKitClaims(text.replace("A7 III body kit would", "A7 III or Sony FX3 would"),[oldKit,sony,fx3],oldKit.names)).not.toEqual([]);
 });
});

describe("account-scoped listing inclusion evidence",()=>{
 const description=`This set comes ready to shoot with a variable ND filter and protective cage.\n\n⭐️ Included in this rental set ⭐️\n\t•\t1× Tilta protective cage\n\t•\t1× Variable ND filter\n\t•\t1× 1TB Lexar Professional CFexpress Type B card (1700MB/s)\n\t•\t3× NP-F570 batteries\n\t•\t1× Battery charger\n\t•\t1× Lens mount cap\n\t•\t1× Carry case\n\nAbout us\n\t•\tPickup in Central London (Trafalgar Square area)\n\n⚡️ Popular Combos ⚡️\n\t•\tDJI Ronin RS3 Pro gimbal\n\nPlease kindly note:\n\t•\tWe always provide chargers with the equipment.`;
 const included=explicitListingIncludedContents(description);
 it("extracts only the exact explicit set list, not nearby pickup, combo, or general-note prose",()=>{
  expect(included).toEqual([
   "1× Tilta protective cage","1× Variable ND filter","1× 1TB Lexar Professional CFexpress Type B card (1700MB/s)",
   "3× NP-F570 batteries","1× Battery charger","1× Lens mount cap","1× Carry case",
  ]);
 });
 it("accepts an exact listing-attributed accessory while respecting physical kit evidence",()=>{
  const kit={names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries","1× 1TB CFexpress Type B card"],listing_contents:included,listing_source:"online_listings" as const};
  const reply="Yes, the kit includes the 1TB CFexpress Type B card (described in the listing as the Lexar Professional 1TB card), and the listing also notes a battery charger as included.";
  expect(unsupportedKitClaims(reply,[kit],["BMPCC 6K Full Frame"])).toEqual([]);
  expect(unsupportedKitClaims("A battery charger is included with the set.", [{...kit,contents:[]}], ["BMPCC 6K Full Frame"])).not.toEqual([]);
 });
 it("does not let a stale listing count override a different physical count",()=>{
  const kit={names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries"],listing_contents:included,listing_source:"online_listings" as const};
  expect(unsupportedKitClaims("The listing specifies three NP-F570 batteries as included.",[kit],["BMPCC 6K Full Frame"])).not.toEqual([]);
 });
 it("extracts a listing's direct kit-introduction heading without opening later prose",()=>{
  const description="In this kit, you'll find everything you need to start shooting:\n• Camera cage\n• Protective carrying case\n\nAbout us\n• Collection in Central London";
  expect(explicitListingIncludedContents(description)).toEqual(["Camera cage","Protective carrying case"]);
 });
});
