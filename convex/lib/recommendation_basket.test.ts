import {describe,expect,it} from "vitest";
import {explicitRecommendationUse,recommendationBasket,proposedInquiryBasket} from "./recommendation_basket";
const ff={name:"Full Frame + Canon kit",qty:1,product_id:1172450};
const pro={name:"Pro body kit",qty:1,product_id:1172895};
const ctx={requires_booking_context:true,open_basket:true,can_replace:true};
describe("recommendation stock uses the intended basket",()=>{
  it('keeps an independent hire separate from an active order without removing booked units',()=>{
    const before=structuredClone([ff,pro]);
    expect(recommendationBasket(before,pro,{...ctx,can_replace:false,booking_use:'separate'})).toMatchObject({ok:true,use:'separate',lines:[pro],removed:[]});
    expect(before).toEqual([ff,pro]);
    expect(recommendationBasket(before,pro,{...ctx,booking_use:'separate',expected_use:'additional'}).ok).toBe(false);
  });
  it("retains both existing kits for an addition",()=>{
    expect(recommendationBasket([ff,pro],pro,{...ctx,booking_use:"additional"}).lines).toEqual([ff,pro,pro]);
  });
  it("cannot bypass a confirmed basket through standalone or omitted use",()=>{
    for(const booking_use of [undefined,"standalone"] as const)
      expect(recommendationBasket([ff,pro],pro,{...ctx,booking_use})).toMatchObject({ok:false,reason:"choose_addition_or_exact_replacement"});
  });
  it("replaces exact listing units while preserving unrelated and remaining units",()=>{
    expect(recommendationBasket([ff,pro],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450})).toMatchObject({ok:true,lines:[pro,pro],removed:[ff]});
    expect(recommendationBasket([{...ff,qty:2},pro],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450})).toMatchObject({ok:true,lines:[ff,pro,pro],removed:[ff]});
  });
  it("cannot release a kit by name, unknown product or ambiguous commercial line",()=>{
    for(const replace_product_id of [undefined,999])
      expect(recommendationBasket([ff],pro,{...ctx,booking_use:"replacement",replace_product_id}).ok).toBe(false);
    expect(recommendationBasket([ff,ff],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450}).ok).toBe(false);
  });
  it("cannot release more units than booked or fractional units",()=>{
    for(const replace_quantity of [0,2,1.5])
      expect(recommendationBasket([ff],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450,replace_quantity}).ok).toBe(false);
  });
  it("does not release in-use kit stock before return confirmation",()=>{
    expect(recommendationBasket([ff],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450,can_replace:false})).toMatchObject({ok:false,reason:"replacement_requires_return_confirmation"});
  });
  it("keeps a new inquiry standalone and does not replace a closed basket",()=>{
    const inquiry={requires_booking_context:false,open_basket:false,can_replace:true};
    expect(recommendationBasket([ff],pro,inquiry)).toMatchObject({ok:true,use:"standalone",lines:[pro]});
    expect(recommendationBasket([ff],pro,{...inquiry,booking_use:"replacement",replace_product_id:1172450})).toMatchObject({ok:false,reason:"replacement_requires_open_basket"});
  });
  it("does not treat an unmapped confirmed basket as empty or mutate booked lines",()=>{
    expect(recommendationBasket([],pro,{...ctx,booking_use:"additional"})).toMatchObject({ok:false,reason:"current_basket_unmapped"});
    const lines=Object.freeze([Object.freeze({...ff,qty:2}),Object.freeze({...pro})]);
    recommendationBasket([...lines],pro,{...ctx,booking_use:"replacement",replace_product_id:1172450});
    expect(lines[0].qty).toBe(2);
  });
});

it("does not use a declared replacement to bypass an explicit additional request",()=>{
  const expected_use=explicitRecommendationUse("Quote only: I need an additional cinema camera alongside both cameras already booked.");
  expect(expected_use).toBe("additional");
  expect(recommendationBasket([ff,pro],pro,{...ctx,expected_use,booking_use:"replacement",replace_product_id:1172450})).toMatchObject({ok:false,reason:"recommendation_use_conflicts_with_latest_request"});
  expect(recommendationBasket([ff,pro],pro,{...ctx,expected_use}).lines).toEqual([ff,pro,pro]);
  expect(explicitRecommendationUse("Could I add another camera, or replace my booked kit instead?")).toBeUndefined();
  expect(explicitRecommendationUse("Suggest a replacement for the Full Frame kit.")).toBe("replacement");
});

it("keeps read-only and explicitly negated requests out of basket-change intent",()=>{
  for(const message of [
    "Do not add anything to my request yet.",
    "Please don't add the camera to my booking.",
    "Can you check a second camera, without adding it to the basket?",
    "I don't want you to add another lens yet.",
  ]) expect(explicitRecommendationUse(message),message).toBeUndefined();
  expect(explicitRecommendationUse("Please add one lens to this rental.")).toBe("additional");
  expect(explicitRecommendationUse("I'd like an extra lens in my booking.")).toBe("additional");
  expect(explicitRecommendationUse("Do not replace the current camera.")).toBeUndefined();
  expect(explicitRecommendationUse("Please replace the booked camera with the A7 III.")).toBe("replacement");
});

describe("complete inquiry basket proposals",()=>{
  const current={name:"Sony FX3 kit",qty:1,product_id:1097510};
  it("treats proposed quantities as final totals when a renter adds a second unit and changes dates",()=>{
    const expected_use=explicitRecommendationUse("Could you extend the rental and add a second Sony FX3 kit?");
    expect(expected_use).toBe("additional");
    expect(proposedInquiryBasket([current],[{...current,qty:2}],{open_basket:true,expected_use})).toEqual({ok:true,use:"proposed",lines:[{...current,qty:2}]});
  });
  it("requires the complete proposal to retain every unchanged item",()=>{
    expect(proposedInquiryBasket([ff,pro],[{...pro,qty:2}],{open_basket:true})).toMatchObject({ok:false,reason:"proposed_basket_drops_current_item"});
    expect(proposedInquiryBasket([ff,pro],[ff,{...pro,qty:2}],{open_basket:true})).toMatchObject({ok:true,use:"proposed",lines:[ff,{...pro,qty:2}]});
  });
  it("keeps replacements on the exact replacement path and rejects duplicate or invalid final lines",()=>{
    expect(proposedInquiryBasket([current],[{...current,qty:2}],{open_basket:true,expected_use:"replacement"})).toMatchObject({ok:false,reason:"replacement_requires_exact_listing_selection"});
    expect(proposedInquiryBasket([current],[current,current],{open_basket:true})).toMatchObject({ok:false,reason:"duplicate_proposed_basket_line"});
    expect(proposedInquiryBasket([current],[{...current,qty:1.5}],{open_basket:true})).toMatchObject({ok:false,reason:"invalid_quantity"});
  });
});
