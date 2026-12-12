// Supabase data layer + lead lifecycle. Client arrays are the source of truth for rendering; this
// module keeps them synced with Supabase. Mutations update the array and re-render immediately,
// then persist in the background. If the write fails, the change is rolled back (the array goes back
// to what it was, the view re-renders) and dbError() says why — the screen never keeps showing
// something the database refused. No realtime multi-tab sync: this is a single-owner tool.
import {sb,dbError,apiFetch} from './sb.js';
import {LEADS,REPS,EVENTS,HISTORY,TASKS,LEAD_MONITORS,LEAD_SIGNALS,OUTREACH_DRAFTS,addedProspects,state,stageOf,SETTINGS} from './state.js';
import {leadById,prospectById,detectGaps,gapSummary,demandSignal,scoreFor,applyOpportunity,money} from './helpers.js';
import {addHistory,dbHistoryToClient,dropHistoryFor,removeHistoryRow} from './history.js';
import {dbTaskToClient} from './tasks.js';
import {dbMonitorToClient,dbSignalToClient} from './monitoring.js';
import {dbOutreachDraftToClient} from './outreachDrafts.js';
import {updateBadges,render} from './router.js';
import {closeDrawer,openLead} from './drawer.js';
import {renderCRM} from './crm.js';
import {auditWebsite} from './finder.js';

export function dbLeadToClient(row){
  const l={id:row.id,sourceId:row.source_id,name:row.name,cat:row.cat,city:row.city,
    province:row.province,postal:row.postal,street:row.street,address:row.address,
    lat:row.lat,lng:row.lng,phone:row.phone,website:row.website,web:row.web,
    rating:row.rating,reviewCount:row.review_count,value:row.value!=null?Number(row.value):null,email:row.email,
    status:row.business_status||'',siteAudit:row.site_audit||null,
    socials:row.socials||{},reviews:row.reviews||[],reviewSummary:row.review_summary||null,hot:row.hot,score:row.score,
    gaps:row.gaps||null,gapSummary:row.gap_summary||'',
    demandSignal:row.demand_signal!=null?+row.demand_signal:null,
    stage:row.stage,rep:row.rep_id,
    notes:row.notes||'',nextAction:row.next_action||'',nextActionAt:row.next_action_at||null,
    opportunityScore:row.opportunity_score!=null?row.opportunity_score:null,
    opportunity:row.opportunity_breakdown||null,
    _enrichChecked:row.enrich_checked,_enrichOk:row.enrich_ok,_enrichNote:row.enrich_note,
    createdAt:row.created_at,updatedAt:row.updated_at};
  // Rows created before the gap columns existed store gaps as NULL — analyse them from the
  // fields we do have (website/rating/review_count/status) so the CRM shows the same tags and
  // score as a freshly-found lead. Recomputed each load; persisted next time the lead is saved.
  // Never backfills opportunity scores for pre-existing rows that already have gaps analysed but
  // predate Phase 2 — those simply have no opportunity score until next re-saved (no fabricated
  // history), but a lead whose gaps we're recomputing anyway gets one for free, same pass.
  if(l.gaps==null){
    l.gaps=detectGaps(l);
    l.gapSummary=gapSummary(l);
    l.demandSignal=demandSignal(l);
    l.score=scoreFor(l);
    if(l.opportunity==null)applyOpportunity(l);
  }
  return l;
}
export function clientLeadToDb(l){
  return{id:l.id,source_id:l.sourceId||null,name:l.name,cat:l.cat,city:l.city,
    province:l.province,postal:l.postal,street:l.street,address:l.address,
    lat:l.lat,lng:l.lng,phone:l.phone,website:!!l.website,web:l.web,
    rating:l.rating,review_count:l.reviewCount,value:l.value!=null?l.value:null,email:l.email,
    business_status:l.status||null,site_audit:l.siteAudit||null,
    socials:l.socials||{},reviews:l.reviews||[],review_summary:l.reviewSummary||null,hot:!!l.hot,score:l.score,
    gaps:l.gaps||[],gap_summary:l.gapSummary||null,
    demand_signal:l.demandSignal!=null?l.demandSignal:null,
    opportunity_score:l.opportunityScore!=null?l.opportunityScore:null,
    opportunity_breakdown:l.opportunity||null,
    opportunity_score_version:l.opportunity&&l.opportunity.version!=null?l.opportunity.version:null,
    stage:l.stage,notes:l.notes||null,next_action:l.nextAction||null,next_action_at:l.nextActionAt||null,
    rep_id:l.rep||null,
    enrich_checked:!!l._enrichChecked,enrich_ok:l._enrichOk==null?null:!!l._enrichOk,enrich_note:l._enrichNote||null};
}
export function dbEventToClient(row){
  return{id:row.id,leadId:row.lead_id,repId:row.rep_id,type:row.type,startsAt:new Date(row.starts_at),durationMinutes:row.duration_minutes};
}
export function clientEventToDb(e){
  return{lead_id:e.leadId,rep_id:e.repId,type:e.type,starts_at:e.startsAt.toISOString(),duration_minutes:e.durationMinutes||30};
}
export async function loadAllData(retrying){
  try{
    const[repsRes,leadsRes,eventsRes,historyRes,tasksRes,monitorsRes,signalsRes,draftsRes]=await Promise.all([
      sb.from('reps').select('*').order('created_at'),
      sb.from('leads').select('*').order('created_at'),
      sb.from('events').select('*').order('starts_at'),
      sb.from('lead_history').select('*').order('at'),
      sb.from('tasks').select('*').order('due_at'),
      sb.from('lead_monitors').select('*'),
      sb.from('lead_signals').select('*').order('detected_at',{ascending:false}),
      sb.from('outreach_drafts').select('*').order('updated_at',{ascending:false}),
    ]);
    if(repsRes.error)throw repsRes.error;
    if(leadsRes.error)throw leadsRes.error;
    if(eventsRes.error)throw eventsRes.error;
    if(historyRes.error)throw historyRes.error;
    if(tasksRes.error)throw tasksRes.error;
    if(monitorsRes.error)throw monitorsRes.error;
    if(signalsRes.error)throw signalsRes.error;
    if(draftsRes.error)throw draftsRes.error;
    REPS.length=0;REPS.push(...repsRes.data);
    LEADS.length=0;LEADS.push(...leadsRes.data.map(dbLeadToClient));
    EVENTS.length=0;EVENTS.push(...eventsRes.data.map(dbEventToClient));
    HISTORY.length=0;HISTORY.push(...historyRes.data.map(dbHistoryToClient));
    TASKS.length=0;TASKS.push(...tasksRes.data.map(dbTaskToClient));
    LEAD_MONITORS.length=0;LEAD_MONITORS.push(...monitorsRes.data.map(dbMonitorToClient));
    LEAD_SIGNALS.length=0;LEAD_SIGNALS.push(...signalsRes.data.map(dbSignalToClient));
    OUTREACH_DRAFTS.length=0;OUTREACH_DRAFTS.push(...draftsRes.data.map(dbOutreachDraftToClient));
    addedProspects.clear();
    LEADS.forEach(l=>{if(l.sourceId)addedProspects.add(l.sourceId);});
  }catch(err){
    // Right after sign-in, Supabase's auth service and database can be a moment out of sync,
    // so a brand-new token's `iat` sometimes lands ahead of the database's clock — a transient
    // "JWT issued at future" from PostgREST that clears itself within a second. Retry once
    // before bothering the user with it.
    if(!retrying&&/issued at future/i.test(err.message||'')){
      await new Promise(r=>setTimeout(r,1500));
      return loadAllData(true);
    }
    dbError('Failed to load your data — '+err.message);
  }
}

// Shared by every optimistic write: report the failure, undo the local change, repaint.
function rollback(msg,error,undo){
  dbError(msg+' — '+error.message+' (the change was undone)');
  try{undo();}finally{updateBadges();render(state.view);}
}
const setInput=(sel,v)=>{const el=document.querySelector(sel);if(el)el.value=v;};
/* ---- lead creation / dedup ---- */
// least-loaded rep gets each new lead — shared by every place a prospect becomes a CRM lead
export function pickRepForNewLead(){
  if(!REPS.length)return null;
  return REPS.reduce((best,r)=>{const n=LEADS.filter(l=>l.rep===r.id).length;return n<best.n?{r,n}:best;},{r:REPS[0],n:1e9}).r;
}
// A prospect is identified by its Google Place id (stored as sourceId). Guard every add-to-CRM
// path against re-adding the same one — otherwise a double-click, or the same business surfacing
// in a later search, quietly creates duplicate leads.
export const alreadyInCRM=sourceId=>addedProspects.has(sourceId)||LEADS.some(l=>l.sourceId===sourceId);
// Insert a new lead, tolerating a race where the same sourceId was inserted by another session/
// device: the DB's unique index on source_id rejects the duplicate (code 23505), which just means
// "already in CRM" — not an error worth alarming the user about.
export function saveNewLead(nl,sourceId,origin){
  sb.from('leads').insert(clientLeadToDb(nl)).then(({error})=>{
    if(!error){addHistory(nl.id,'created',origin||('Added from Lead Finder'+(nl.gapSummary?' — '+nl.gapSummary:'')),{});return;}
    if(error.code==='23505'){addedProspects.add(sourceId);return;}
    rollback('Failed to save lead',error,()=>{
      const i=LEADS.findIndex(l=>l.id===nl.id); if(i>=0)LEADS.splice(i,1);
      if(sourceId)addedProspects.delete(sourceId);
      dropHistoryFor(nl.id);
    });
  });
}
/* ---- enrichment persistence ---- */
export function persistEnrich(kind,id,b){
  if(kind!=='lead')return; // prospects are pre-CRM and never touch Supabase
  sb.from('leads').update({socials:b.socials||{},enrich_checked:true,enrich_ok:b._enrichOk,enrich_note:b._enrichNote}).eq('id',id)
    .then(({error})=>{if(error)dbError('Failed to save enrichment — '+error.message);});
}
// Socials enrichment via the /api/socials proxy (Tavily). No dedicated UI surface right now —
// the drawer wires this in during the ENRICH step; for now it updates the lead + persists.
export async function reEnrich(kind,id){
  const b=kind==='lead'?leadById(id):prospectById(id);
  if(!b)return;
  b._enrichChecked=true;
  try{
    const qs=new URLSearchParams({url:b.web||'',name:b.name||'',city:b.city||''});
    const res=await apiFetch('/api/socials?'+qs.toString());
    const data=await res.json();
    if(data.error){
      b._enrichOk=false; b._enrichNote=data.error;
      persistEnrich(kind,id,b);
      return;
    }
    b.socials=b.socials||{};
    if(data.instagram){b.socials.instagram=data.instagram;b.socials.instagramSource=data.instagramSource;}
    if(data.facebook){b.socials.facebook=data.facebook;b.socials.facebookSource=data.facebookSource;}
    const found=[data.instagram&&'Instagram',data.facebook&&'Facebook'].filter(Boolean);
    const anyUnverified=data.instagramSource==='search'||data.facebookSource==='search';
    b._enrichOk=true;
    b._enrichNote=found.length?found.join(' & ')+' found'+(anyUnverified?' (via search — please verify)':''):'No social links found';
    if(state.view==='crm')renderCRM();
    persistEnrich(kind,id,b);
  }catch(err){
    b._enrichOk=false; b._enrichNote='Scrape failed — '+err.message;
    persistEnrich(kind,id,b);
  }
}

// Website-quality (PageSpeed/Lighthouse) check, on demand — for a lead that either wasn't found
// via the Finder (so was never auto-audited) or whose earlier audit failed/timed out. Recomputes
// gaps/score same as the Finder's batch audit does, and persists + logs it.
export async function auditLeadSite(id){
  const l=leadById(id); if(!l||!l.website||!l.web)return;
  try{
    l.siteAudit=await auditWebsite(l.web);
  }catch(err){
    dbError('Site quality check failed — '+err.message);
    return;
  }
  l.gaps=detectGaps(l); l.gapSummary=gapSummary(l); l.demandSignal=demandSignal(l); l.score=scoreFor(l);
  applyOpportunity(l);
  addHistory(id,'note',l.siteAudit.issues&&l.siteAudit.issues.length?('Site check: '+l.siteAudit.issues.join(', ')):'Site check: no issues found',{});
  sb.from('leads').update({site_audit:l.siteAudit,gaps:l.gaps,gap_summary:l.gapSummary,demand_signal:l.demandSignal,score:l.score,opportunity_score:l.opportunityScore,opportunity_breakdown:l.opportunity}).eq('id',id)
    .then(({error})=>{if(error)dbError('Failed to save site audit — '+error.message);});
  if(state.view==='crm')renderCRM();
  if(document.querySelector('#drawer.open'))openLead(id);
}

/* ---- lead mutation ---- */
export function deleteLead(id){
  const i=LEADS.findIndex(l=>l.id===id); if(i<0)return;
  const lead=LEADS[i];
  // if this lead came from a Lead Finder search, free its source id so it can resurface
  if(lead.sourceId)addedProspects.delete(lead.sourceId);
  LEADS.splice(i,1);
  const goneEvents=[],goneHistory=[],goneTasks=[],goneMonitors=[],goneSignals=[],goneDrafts=[];
  for(let j=EVENTS.length-1;j>=0;j--){if(EVENTS[j].leadId===id)goneEvents.push(...EVENTS.splice(j,1));} // DB cascades the row; array doesn't auto-sync
  for(let j=HISTORY.length-1;j>=0;j--){if(HISTORY[j].leadId===id)goneHistory.push(...HISTORY.splice(j,1));} // DB cascades; array doesn't
  for(let j=TASKS.length-1;j>=0;j--){if(TASKS[j].leadId===id)goneTasks.push(...TASKS.splice(j,1));} // DB cascades; array doesn't
  for(let j=LEAD_MONITORS.length-1;j>=0;j--){if(LEAD_MONITORS[j].leadId===id)goneMonitors.push(...LEAD_MONITORS.splice(j,1));} // DB cascades; array doesn't
  for(let j=LEAD_SIGNALS.length-1;j>=0;j--){if(LEAD_SIGNALS[j].leadId===id)goneSignals.push(...LEAD_SIGNALS.splice(j,1));} // DB cascades; array doesn't
  for(let j=OUTREACH_DRAFTS.length-1;j>=0;j--){if(OUTREACH_DRAFTS[j].leadId===id)goneDrafts.push(...OUTREACH_DRAFTS.splice(j,1));} // DB cascades; array doesn't
  closeDrawer(); updateBadges();
  render(state.view);
  sb.from('leads').delete().eq('id',id).then(({error})=>{
    if(error)rollback('Failed to delete lead',error,()=>{
      LEADS.splice(Math.min(i,LEADS.length),0,lead);
      EVENTS.push(...goneEvents); HISTORY.push(...goneHistory); TASKS.push(...goneTasks);
      LEAD_MONITORS.push(...goneMonitors); LEAD_SIGNALS.push(...goneSignals); OUTREACH_DRAFTS.push(...goneDrafts);
      if(lead.sourceId)addedProspects.add(lead.sourceId);
    });
  });
}
export function setStage(id,stage){
  const l=leadById(id); if(!l||l.stage===stage)return;
  const from=l.stage; l.stage=stage;
  const row=addHistory(id,'stage_change','Moved to '+stageOf(stage).name,{from,to:stage});
  openLead(id); render(state.view);
  sb.from('leads').update({stage}).eq('id',id).then(({error})=>{
    if(error)rollback('Failed to save stage change',error,()=>{l.stage=from;removeHistoryRow(row);if(leadById(id))openLead(id);});
  });
}
// Notes = a single freeform field, saved on blur. next-action = short text + optional date.
// Each save that actually changes something drops a history row so the timeline shows it.
export function saveLeadNotes(id){
  const l=leadById(id); if(!l)return;
  const el=document.querySelector('#lead-notes'); if(!el)return;
  const val=el.value.trim();
  if(val===(l.notes||''))return;
  const prev=l.notes;
  l.notes=val;
  const row=addHistory(id,'note',val?('“'+(val.length>90?val.slice(0,90)+'…':val)+'”'):'Note cleared',{});
  sb.from('leads').update({notes:val||null}).eq('id',id).then(({error})=>{
    if(error)rollback('Failed to save note',error,()=>{l.notes=prev;removeHistoryRow(row);setInput('#lead-notes',prev||'');});
  });
}
// Deal value: typed amount (blank = unvalued) or a package picked from Settings, which just fills in
// that package's price. Saved like notes — on change, with a history row whenever it actually changes.
export function pickLeadPackage(id){
  const sel=document.querySelector('#lead-pkg'), inp=document.querySelector('#lead-value');
  if(!sel||!inp)return;
  const pkg=SETTINGS.packages.find(p=>p.id===sel.value);
  if(!pkg)return;                       // "Custom amount" — leave the typed number alone
  inp.value=String(pkg.price);
  saveLeadValue(id);
}
export function saveLeadValue(id){
  const l=leadById(id); if(!l)return;
  const inp=document.querySelector('#lead-value'), sel=document.querySelector('#lead-pkg');
  if(!inp)return;
  const raw=inp.value.trim().replace(/[$,\s]/g,'');
  let val=null;
  if(raw!==''){
    val=Number(raw);
    if(!Number.isFinite(val)||val<0){dbError('Deal value must be a number of 0 or more.');inp.value=l.value!=null?l.value:'';return;}
    val=Math.round(val*100)/100;
  }
  const before=l.value!=null?Number(l.value):null;
  if(val===before)return;
  const pkg=sel&&SETTINGS.packages.find(p=>p.id===sel.value&&p.price===val);
  const prevPkg=sel?sel.value:'';
  l.value=val;
  if(sel&&!pkg)sel.value='';           // the amount no longer matches the picked package
  const row=addHistory(id,'value',
    val==null?'Deal value cleared':before==null?`Deal value set to ${money(val)}${pkg?' ('+pkg.name+')':''}`:`Deal value changed from ${money(before)} to ${money(val)}${pkg?' ('+pkg.name+')':''}`,
    {from:before,to:val,package:pkg?pkg.name:null});
  const hint=document.querySelector('#lead-value-hint');
  if(hint)hint.style.display=val==null?'':'none';
  sb.from('leads').update({value:val}).eq('id',id)
    .then(({error})=>{
      if(error)rollback('Failed to save deal value',error,()=>{
        l.value=before;removeHistoryRow(row);
        setInput('#lead-value',before!=null?String(before):'');setInput('#lead-pkg',prevPkg);
        const h=document.querySelector('#lead-value-hint');if(h)h.style.display=before==null?'':'none';
      });
    });
  render(state.view);
}
export function saveLeadNextAction(id){
  const l=leadById(id); if(!l)return;
  const t=document.querySelector('#lead-next'), d=document.querySelector('#lead-next-at');
  if(!t)return;
  const text=t.value.trim(), at=(d&&d.value)||null;
  if(text===(l.nextAction||'')&&at===(l.nextActionAt?String(l.nextActionAt).slice(0,10):null))return;
  const prevText=l.nextAction, prevAt=l.nextActionAt;
  l.nextAction=text; l.nextActionAt=at;
  const row=addHistory(id,'next_action',text?('Next: '+text+(at?' ('+at+')':'')):'Next action cleared',{at});
  sb.from('leads').update({next_action:text||null,next_action_at:at}).eq('id',id)
    .then(({error})=>{
      if(error)rollback('Failed to save next action',error,()=>{
        l.nextAction=prevText;l.nextActionAt=prevAt;removeHistoryRow(row);
        setInput('#lead-next',prevText||'');setInput('#lead-next-at',prevAt?String(prevAt).slice(0,10):'');
      });
    });
  render(state.view);
}
