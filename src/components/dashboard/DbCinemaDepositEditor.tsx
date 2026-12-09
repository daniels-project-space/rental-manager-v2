"use client";
import {DbCinemaRefundStatus,type DepositSettlement} from "./DbCinemaRefundStatus";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { makeFunctionReference } from "convex/server";
import styles from "./RentalControls.module.css";
import depositStyles from "./DbCinemaDepositEditor.module.css";
import { type SavedReturnClaim, type WebsiteReturnClaimOutcome, useWebsiteReturnClaim, websiteReturnSecurity, WebsiteReturnClaimFields, WebsiteReturnClaimOutcomes } from "./WebsiteReturnClaimFields";

const contextRef=makeFunctionReference<"action">("dbcinema_chat:returnInspectionContext");
const previewRef=makeFunctionReference<"action">("dbcinema_chat:previewReturn");
const completeRef=makeFunctionReference<"action">("dbcinema_chat:completeReturn");
const evidenceRef=makeFunctionReference<"action",{booking_id:string},Array<{id:string;name:string;size:number}>>("dbcinema_chat:returnClaimEvidence");
type Inspection={key:string;condition:"good"|"issue";details:string;openCase:boolean};
type Context={claimExecutionEnabled?:boolean;depositSettlement?:DepositSettlement;status:string;depositAmount:number;depositHoldAmount:number;depositRefunded:boolean;depositKept:number;depositRefundAmount:number;securityPolicyVersion:string|null;savedCardLimit:number;replacementValue:number;items:Array<{key:string;title:string;imageSources?:string[]}>;returnDecision?:(SavedReturnClaim&{actualReturnedAt:number;damageKept:number;depositKept?:number;damageNote?:string;chargeLate:boolean;lateWaiverReason?:string;inspection?:Inspection[]})|null;returnStatement?:unknown;lateRateNeedsReview?:boolean;lateQuote?:{amount:number}|null};
type Review={snapshot:string;financial:{depositRefund:number;damageFromDeposit:number;holdRelease:number;damageAssessed?:number;lateAssessed?:number};alreadySettled:boolean;statement:{damageNote?:string;damageAssessed?:number};email:{subject:string;html:string}};
const currencyFormat=new Intl.NumberFormat("en-GB",{style:"currency",currency:"GBP"});
const gbp=(value:number)=>currencyFormat.format(value);

export function DbCinemaDepositEditor({bookingId,onComplete}:{bookingId:string;onComplete:()=>Promise<void>}) {
  return <ScopedDepositEditor key={bookingId} bookingId={bookingId} onComplete={onComplete}/>;
}
function ScopedDepositEditor({bookingId,onComplete}:{bookingId:string;onComplete:()=>Promise<void>}) {
  const get=useAction(contextRef),preview=useAction(previewRef),complete=useAction(completeRef),getEvidence=useAction(evidenceRef);
  const alive=useRef(true),flight=useRef(false);
  const [context,setContext]=useState<Context|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [inspection,setInspection]=useState<Record<string,Inspection>>({}),[damage,setDamage]=useState("0"),[kept,setKept]=useState(0),[reason,setReason]=useState("");
  const [returnedAt,setReturnedAt]=useState(Date.now),[chargeLate,setChargeLate]=useState(false),[lateReason,setLateReason]=useState("");
  const [review,setReview]=useState<{key:string;value:Review}|null>(null),[confirmed,setConfirmed]=useState(false);
  const [outcomes,setOutcomes]=useState<{claims?:WebsiteReturnClaimOutcome[];lateAmount?:number}|null>(null);
  const security=websiteReturnSecurity(context),isCash=security.cash,assessed=Number(damage),frozen=!!context?.returnDecision;
  const issueItems=context?.items.filter(item=>inspection[item.key]?.condition==="issue")??[];
  const loadEvidence=useCallback(()=>getEvidence({booking_id:bookingId}),[bookingId,getEvidence]);
  const claim=useWebsiteReturnClaim({context,damage:assessed,depositKept:isCash?kept:0,chargeLate,issueItems,loadEvidence});
  const restoreClaim=claim.restore;
  const load=useCallback(async(actualReturnedAt?:number)=>{
    const next=await get({booking_id:bookingId,actualReturnedAt}) as Context;
    if(!alive.current)return next;
    setContext(next);
    if(next.returnDecision){const decision=next.returnDecision;setReturnedAt(decision.actualReturnedAt);setDamage(String(decision.damageKept));setKept(decision.depositKept??0);setReason(decision.damageNote??"");setChargeLate(decision.chargeLate);setLateReason(decision.lateWaiverReason??"");setInspection(Object.fromEntries((decision.inspection??[]).map(row=>[row.key,row])));restoreClaim(decision);}
    return next;
  },[get,bookingId,restoreClaim]);
  useEffect(()=>{alive.current=true;setBusy(true);void load().catch(()=>{if(alive.current)setError("Could not load this rental’s return controls.")}).finally(()=>{if(alive.current)setBusy(false)});return()=>{alive.current=false}},[load]);
  useEffect(()=>{if(!context?.returnDecision||!context.depositSettlement||!["pending","awaiting_approval","processing"].includes(context.depositSettlement.state))return;const refresh=()=>{if(document.visibilityState==="visible")void load().catch(()=>{})};const timer=setInterval(refresh,20000);document.addEventListener("visibilitychange",refresh);return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",refresh)}},[context?.depositSettlement?.state,!!context?.returnDecision,load]);
  const selection={booking_id:bookingId,actual_returned_at:returnedAt,damage_assessed:assessed,...(isCash?{deposit_kept:kept}:{}),reason:reason.trim()||undefined,charge_late:chargeLate&&(frozen||claim.late>0),late_waiver_reason:claim.legacyDecision?lateReason.trim()||undefined:undefined,inspection:Object.values(inspection),...claim.fields};
  const selectionKey=JSON.stringify(selection);
  const reviewed=review?.key===selectionKey?review.value:null;
  const valid=!!context&&["active","confirmed","returned"].includes(context.status)&&!context.returnStatement&&Number.isFinite(assessed)&&assessed>=0&&assessed<=security.damageLimit&&context.items.length>0&&context.items.every(item=>inspection[item.key]&&(inspection[item.key].condition==="good"||inspection[item.key].details.trim().length>=10))&&(assessed===0||reason.trim().length>=10&&Object.values(inspection).some(row=>row.condition==="issue"))&&(!isCash||kept>=0&&kept<=Math.min(context.depositAmount,assessed))&&(!claim.legacyDecision||chargeLate||!(context.lateQuote?.amount)||lateReason.trim().length>=5)&&claim.valid;
  async function prepare(){if(!valid||flight.current)return;claim.setOwnerCode("");flight.current=true;setBusy(true);setError("");setConfirmed(false);try{const value=await preview(selection) as Review;if(alive.current)setReview({key:selectionKey,value})}catch{if(alive.current)setError("The return could not be reviewed. Check the inspection and recorded amounts.")}finally{flight.current=false;if(alive.current)setBusy(false)}}
  const requiresClaimRollout=claim.hasClaim||selection.charge_late;
  const canComplete=valid&&!!reviewed?.snapshot&&confirmed&&!reviewed?.alreadySettled&&(!requiresClaimRollout||!!context?.claimExecutionEnabled)&&(!claim.needsOwnerCode||!!claim.ownerCode.trim());
  async function finish(){if(!canComplete||!reviewed||flight.current)return;const ownerClaimToken=claim.needsOwnerCode?claim.ownerCode.trim():undefined;claim.setOwnerCode("");flight.current=true;setBusy(true);setError("");try{const result=await complete({...selection,reviewed_snapshot:reviewed.snapshot,confirmed:true,ownerClaimToken}) as {claims?:WebsiteReturnClaimOutcome[];lateAmount?:number};if(alive.current){setOutcomes(result);setReview(null);setConfirmed(false);await load();await onComplete()}}catch(e:any){if(alive.current){setError(e?.data?.message??"Completion did not finish. Resume the saved decision after checking the Website return status.");setReview(null);setConfirmed(false);await load().catch(()=>{})}}finally{flight.current=false;if(alive.current)setBusy(false)}}
  async function useCurrentTime(){const at=Date.now();setBusy(true);setReview(null);setConfirmed(false);try{const next=await load(at);if(alive.current&&!next.returnDecision)setReturnedAt(at);}catch{if(alive.current)setError("Could not check the current return time.");}finally{if(alive.current)setBusy(false);}}
  function condition(item:Context["items"][number],value:"good"|"issue"){setInspection(previous=>({...previous,[item.key]:{key:item.key,condition:value,details:value==="good"?"":previous[item.key]?.details??"",openCase:false}}));setConfirmed(false)}
  if(!context)return <div role="status">{error||"Loading return controls…"}<button type="button" disabled={busy} onClick={()=>void load().catch(()=>setError("Could not load return controls."))}>Retry</button></div>;
  const refundStatus=isCash&&context.returnDecision&&context.depositSettlement?<DbCinemaRefundStatus bookingId={bookingId} settlement={context.depositSettlement} onUpdated={async()=>{await load();}}/>:null;
  const claimOutcomes=<WebsiteReturnClaimOutcomes claims={outcomes?.claims} combined={(outcomes?.lateAmount??0)>0}/>;
  if(context.returnStatement)return <section className={styles.moneyControl}><h4>Return recorded</h4>{refundStatus}{claimOutcomes}<div className={styles.moneyResult}><div><span>Deposit retained</span><strong>{gbp(context.depositKept)}</strong></div><div><span>Refund recorded</span><strong>{gbp(context.depositRefundAmount)}</strong></div></div><p>The itemised completion statement records the retained amount and reason.</p></section>;
  return <section className={`${styles.moneyControl} ${depositStyles.panel}`} aria-label="DB Cinema web deposit and return">
    {refundStatus}
    {claimOutcomes}
    <div className={styles.moneyReceipt}><span>Refundable deposit paid</span><strong>{gbp(context.depositAmount)}</strong></div>
    {security.collectionLimit!==null&&<p>Signed saved-card collection limit · {gbp(security.collectionLimit)} · no funds held</p>}
    {!security.savedCard&&context.depositHoldAmount>0&&<p>Original card authorisation · {gbp(context.depositHoldAmount)}</p>}
    <p>Return recorded {new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/London",dateStyle:"medium",timeStyle:"short"}).format(returnedAt)} · London</p>
    {!frozen&&<button type="button" disabled={busy} onClick={()=>void useCurrentTime()}>Use current return time</button>}
    {isCash&&<><label className={styles.amountField}><span>Keep from deposit</span><div><span>£</span><input aria-label="Deposit to retain" type="number" min="0" max={context.depositAmount} step="0.01" value={kept} disabled={busy||frozen} onChange={e=>{const value=Number(e.target.value);setKept(value);if(value>assessed)setDamage(String(value));setConfirmed(false)}}/></div></label><input aria-label="Deposit retention slider" type="range" min="0" max={context.depositAmount} step="0.01" value={kept} disabled={busy||frozen} onChange={e=>{const value=Number(e.target.value);setKept(value);if(value>assessed)setDamage(String(value));setConfirmed(false)}}/><div className={styles.moneyPresets}>{[[0,"Refund all"],[context.depositAmount/2,"Keep half"],[context.depositAmount,"Keep all"]].map(([value,label])=><button key={String(label)} type="button" disabled={busy||frozen} onClick={()=>{setKept(Number(value));if(Number(value)>assessed)setDamage(String(value));setConfirmed(false)}}>{label}</button>)}</div><div className={styles.moneyResult}><div><span>Renter receives</span><strong>{gbp(context.depositAmount-kept)}</strong></div>{context.securityPolicyVersion!=="2026-10-refundable-assessment-v2"&&<div><span>Combined card allowance</span><b>{gbp(Math.max(0,context.savedCardLimit-kept))}</b></div>}</div></>}
    <div className={depositStyles.inspectionHeader}><h4>Inspect the equipment</h4><button type="button" disabled={busy||frozen} onClick={()=>{setInspection(Object.fromEntries(context.items.map(item=>[item.key,{key:item.key,condition:"good",details:"",openCase:false}])));setDamage("0");setKept(0);setReason("");setConfirmed(false)}}>Mark all good</button></div>
    {context.items.map(item=><div key={item.key} className={depositStyles.item}><div style={{display:"flex",gap:10,alignItems:"center"}}>{item.imageSources?.find(url=>/^https:\/\//.test(url))&&<img src={item.imageSources.find(url=>/^https:\/\//.test(url))} alt={item.title} width={48} height={48} style={{objectFit:"contain",flexShrink:0}} onError={e=>{e.currentTarget.style.visibility="hidden"}}/>}<strong>{item.title}</strong></div><div className={styles.moneyPresets}>{(["good","issue"] as const).map(value=><button key={value} type="button" aria-pressed={inspection[item.key]?.condition===value} disabled={busy||frozen} onClick={()=>condition(item,value)}>{value==="good"?"Good condition":"Issue found"}</button>)}</div>{inspection[item.key]?.condition==="issue"&&<><label className={depositStyles.textField}>Issue details<textarea disabled={busy||frozen} value={inspection[item.key].details} onChange={e=>setInspection(previous=>({...previous,[item.key]:{...previous[item.key],details:e.target.value}}))}/></label><label className={depositStyles.checkField}><input type="checkbox" checked={inspection[item.key].openCase} disabled={busy||frozen} onChange={e=>setInspection(previous=>({...previous,[item.key]:{...previous[item.key],openCase:e.target.checked}}))}/>Open a damage case for this item</label></>}</div>)}
    <label className={styles.amountField}><span>Damage or loss assessed</span><div><span>£</span><input aria-label="Damage assessment" type="number" min="0" max={security.damageLimit} step="0.01" value={damage} disabled={busy||frozen} onChange={e=>{setDamage(e.target.value);setKept(previous=>Math.min(previous,Math.max(0,Number(e.target.value))));setConfirmed(false)}}/></div></label>
    {assessed>0&&<label className={depositStyles.textField}>Retained amount and evidence<textarea aria-label="Deposit retention reason" disabled={busy||frozen} value={reason} onChange={e=>{setReason(e.target.value);setConfirmed(false)}} placeholder="Which item, what happened, and why this amount is retained"/></label>}
    {context.lateRateNeedsReview&&<p>Late rate needs review. You can still record the return without a late claim.</p>}
    {(context.lateQuote?.amount??0)>0&&<label className={depositStyles.checkField}><input type="checkbox" checked={chargeLate} disabled={busy||frozen} onChange={e=>setChargeLate(e.target.checked)}/>Include the calculated late amount · {gbp(context.lateQuote!.amount)}</label>}
    {claim.legacyDecision&&!chargeLate&&!!context.lateQuote?.amount&&<p>Saved waiver: {lateReason}</p>}
    <WebsiteReturnClaimFields claim={claim} issueItems={issueItems} frozen={frozen} busy={busy} showOwnerCode={!!reviewed&&!!context.claimExecutionEnabled} bookingId={bookingId}/>
    {requiresClaimRollout&&!context.claimExecutionEnabled&&<p role="status">Claim review is available. Website claim settlement is awaiting rollout approval.</p>}
    <button type="button" className={styles.send} disabled={busy||!valid} onClick={()=>void prepare()}>{busy?"Preparing…":"Review completion"}</button>
    {reviewed&&<div className={styles.moneyResult}><div><span>Refund to original card</span><strong>{gbp(reviewed.financial.depositRefund)}</strong></div><div><span>Deposit retained</span><strong>{gbp(reviewed.financial.damageFromDeposit)}</strong></div><div><span>Card hold release</span><strong>{gbp(reviewed.financial.holdRelease)}</strong></div>{security.savedCard&&<div><span>Damage or loss assessed</span><strong>{gbp(reviewed.financial.damageAssessed??0)}</strong></div>}<div><span>Late rental assessed</span><strong>{gbp(reviewed.financial.lateAssessed??0)}</strong></div><label className={depositStyles.checkField}><input type="checkbox" checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}/>I confirm the reviewed inspection and itemised return statement.</label><button type="button" className={styles.send} disabled={busy||!canComplete} onClick={()=>void finish()}>{busy?"Completing…":claim.hasClaim?"Complete return & settle reviewed claim":"Complete return & release unused security"}</button></div>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
