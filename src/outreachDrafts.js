// Phase 7: Evidence-backed AI Outreach Engine — client side. The drawer's existing "Outreach email"
// quick panel (src/outreach.js) is untouched; this is the new, objective-driven, persisted workflow:
// pick an objective (or ground the draft in a detected monitoring signal), review the evidence it
// would be grounded in, generate, edit, and move it through a lifecycle (draft -> reviewed -> sent ->
// replied/follow-up -> closed). Config/evidence come from two cheap server routes
// (api/outreach-context.js, no AI call; api/outreach-draft.js, one Claude call) — persistence of the
// row itself is a straight browser->Supabase write under RLS, the same optimistic-write-then-persist
// shape as src/tasks.js and src/monitoring.js, since saving/editing/closing a draft touches no secret
// and costs nothing.
import {$,leadById,esc,escAttr,timeAgo} from './helpers.js';
import {OUTREACH_DRAFTS,LEAD_SIGNALS,state} from './state.js';
import {sb,apiFetch,dbError} from './sb.js';
import {addHistory,removeHistoryRow} from './history.js';
import {createTask} from './tasks.js';
import {signalsForLead} from './monitoring.js';
import {hunterSender,icp} from './hunter.js';
import {suppressionForLead} from './compliance.js';
import {ic} from './icons.js';
import {updateBadges,render} from './router.js';
import {openLead} from './drawer.js';

// Mirrors OBJECTIVES in server/outreachContext.js — see that file's header for why there's no shared
// module between server/ (Node) and src/ (browser), same reasoning as opportunityScore.js/monitoring.js.
export const OBJECTIVES={
  website_redesign:'Website redesign or improvement',
  mobile_experience:'Better mobile experience',
  conversion_optimization:'Conversion optimization',
  booking_capture:'Booking or lead-capture improvements',
  marketing_services:'Marketing services',
  business_growth:'Business growth opportunities',
  monitoring_signal:'Responding to a detected change',
  custom:'Custom objective',
};
const PICKABLE=Object.keys(OBJECTIVES).filter(k=>k!=='monitoring_signal'&&k!=='custom');
// Lightweight keyword lists for ordering the picker BEFORE /api/outreach-context has answered (that
// route returns the server's own, authoritative suggestedObjectives once loaded) — same deterministic,
// no-AI technique, kept intentionally small since this is only a first-paint default, not a filter.
const OBJECTIVE_KEYWORDS={
  website_redesign:['website','web design','site','redesign'],mobile_experience:['mobile','responsive','phone'],
  conversion_optimization:['conversion','funnel','checkout'],booking_capture:['booking','appointment','schedule','lead capture','form'],
  marketing_services:['marketing','seo','ads','social media'],business_growth:['growth','expansion','scale'],
};
function defaultObjective(){
  const b=icp()||{}, text=[b.offer,b.problems,b.idealClient].filter(Boolean).join(' ').toLowerCase();
  return PICKABLE.find(k=>OBJECTIVE_KEYWORDS[k].some(kw=>text.includes(kw)))||PICKABLE[0];
}
const STATUS_LABEL={draft:'Draft',reviewed:'Reviewed',sent:'Sent',replied:'Replied',follow_up_due:'Follow-up due',closed:'Closed'};
// Mirrors the DB trigger in supabase/migrations/20261215000000_outreach_drafts_lifecycle_guard.sql —
// kept here too so an invalid click shows a clear message immediately instead of a raw DB error
// round-tripping back. 'closed' is terminal on both sides: no entry reopens a closed draft.
const ALLOWED_TRANSITIONS={draft:['reviewed','closed'],reviewed:['draft','sent','closed'],sent:['replied','follow_up_due','closed'],replied:['follow_up_due','closed'],follow_up_due:['closed'],closed:[]};

export function dbOutreachDraftToClient(r){
  return{id:r.id,leadId:r.lead_id,signalId:r.signal_id,objective:r.objective,objectiveLabel:r.objective_label||'',
    subject:r.subject||'',body:r.body||'',status:r.status,evidence:r.evidence||[],messageHash:r.message_hash||null,
    model:r.model||null,createdAt:new Date(r.created_at),updatedAt:new Date(r.updated_at),
    sentAt:r.sent_at?new Date(r.sent_at):null,repliedAt:r.replied_at?new Date(r.replied_at):null,
    closedAt:r.closed_at?new Date(r.closed_at):null};
}
function clientOutreachDraftToDb(d){
  return{lead_id:d.leadId,signal_id:d.signalId||null,objective:d.objective,objective_label:d.objectiveLabel||null,
    subject:d.subject||'',body:d.body||'',status:d.status,evidence:d.evidence||[],message_hash:d.messageHash||null,
    model:d.model||null,sent_at:d.sentAt?d.sentAt.toISOString():null,replied_at:d.repliedAt?d.repliedAt.toISOString():null,
    closed_at:d.closedAt?d.closedAt.toISOString():null};
}

export const draftsForLead=leadId=>OUTREACH_DRAFTS.filter(d=>d.leadId===leadId).sort((a,b)=>b.updatedAt-a.updatedAt);
export const activeDraftFor=(leadId,objective,objectiveLabel)=>
  OUTREACH_DRAFTS.find(d=>d.leadId===leadId&&d.status!=='closed'&&d.objective===objective&&
    (objective!=='custom'||(d.objectiveLabel||'')===(objectiveLabel||'')))||null;

/* ---------------------------------------------------------------- module (per-drawer) state */
let oLead=null, selObjective='website_redesign', selObjectiveLabel='', selSignalId=null;
let ctx=null, ctxLoading=false, variant=0;

function resetSelection(l){
  if(oLead===l.id)return;
  oLead=l.id; selObjective=defaultObjective(); selObjectiveLabel=''; selSignalId=null; ctx=null; variant=0;
}

async function messageHash(subject,body){
  const normalized=(subject+'\n'+body).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,' ').replace(/\s+/g,' ').trim();
  try{
    const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(normalized));
    return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
  }catch{return null;} // no Web Crypto (very old browser) — duplicate-message detection just degrades to the recency check
}

function rerender(){
  updateBadges();render(state.view);
  if(document.querySelector('#drawer.open')&&oLead)openLead(oLead);
}
function rollback(msg,error){dbError(msg+' — '+error.message+' (the change was undone)');rerender();}

/* ---------------------------------------------------------------- context (evidence) */
async function loadContext(leadId){
  ctxLoading=true; ctx=null; rerender();
  try{
    const res=await apiFetch('/api/outreach-context',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({leadId,objective:selObjective,objectiveLabel:selObjectiveLabel,signalId:selSignalId})});
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
    ctx=data;
  }catch(err){
    ctx={error:err.message};
  }finally{
    ctxLoading=false; rerender();
  }
}
export function checkEvidence(leadId){loadContext(leadId);}

/* ---------------------------------------------------------------- selection */
export function pickObjective(leadId,objective){
  selObjective=objective; if(objective!=='custom')selObjectiveLabel=''; selSignalId=objective==='monitoring_signal'?selSignalId:null;
  ctx=null; rerender();
}
export function setCustomLabel(leadId,label){selObjectiveLabel=String(label||'').trim().slice(0,120);ctx=null;rerender();}
export function pickSignal(leadId,signalId){
  selSignalId=signalId||null; selObjective=signalId?'monitoring_signal':'website_redesign'; ctx=null; rerender();
}
// Entry point from a signal row's "Draft outreach" button (monitoring.js / dashboard card) — jumps
// straight to that lead's drawer with the objective pre-set to this exact detected change. Never
// generates or sends anything on its own — the user still reviews and clicks Generate themselves.
export function draftFromSignal(signalId){
  const sig=LEAD_SIGNALS.find(s=>s.id===signalId); if(!sig)return;
  oLead=sig.leadId; selObjective='monitoring_signal'; selObjectiveLabel=''; selSignalId=signalId; ctx=null; variant=0;
  openLead(sig.leadId);
  loadContext(sig.leadId);
}

/* ---------------------------------------------------------------- generate / save */
// Phase 7.1 item 3: a generation in flight for this exact lead+objective+label is tracked so a
// double-click (or a slow network response) can never fire a second paid request — the server-side
// unique index is still the authority against two DIFFERENT clients/tabs racing, but this stops the
// much more common single-user double-submit before it ever reaches the network.
const inFlightGenerations=new Set();
const generationKey=(leadId,objective,label)=>leadId+'::'+objective+'::'+(label||'');
export function isGenerating(leadId,objective,label){return inFlightGenerations.has(generationKey(leadId,objective,label));}

export async function generateDraft(leadId){
  const l=leadById(leadId); if(!l)return;
  const sup=suppressionForLead(l);
  if(sup){dbError(`${sup.address} is on your suppression list — not drafting outreach to this lead.`);return;}
  const key=generationKey(leadId,selObjective,selObjectiveLabel);
  if(inFlightGenerations.has(key))return; // already drafting this exact objective — ignore the repeat click
  inFlightGenerations.add(key);
  const existing=activeDraftFor(leadId,selObjective,selObjectiveLabel);
  variant=existing&&existing.subject?variant+1:0;
  rerender();
  try{
    const sentHashes=OUTREACH_DRAFTS.filter(d=>d.leadId===leadId&&d.messageHash).map(d=>d.messageHash);
    const res=await apiFetch('/api/outreach-draft',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({leadId,objective:selObjective,objectiveLabel:selObjectiveLabel,signalId:selSignalId,variant,sender:hunterSender(),sentHashes})});
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
    await upsertDraft(leadId,{subject:data.subject,body:data.body,model:data.model,evidence:data.evidence||[],messageHash:data.messageHash||null,warnings:data.warnings||[]});
  }catch(err){
    dbError('Failed to draft outreach — '+err.message);
    rerender();
  }finally{
    inFlightGenerations.delete(key);
    rerender();
  }
}

// Creates the draft row if none is active for this objective yet, otherwise overwrites the existing
// one in place (the normal "Regenerate" path) — this is what keeps the DB's unique-active-objective
// index from ever being hit by ordinary use. `extra.warnings` (duplicate-contact / near-identical
// message) are shown once, right after generation, via dbError's toast rather than persisted.
async function upsertDraft(leadId,{subject,body,model,evidence,messageHash:hash,warnings}){
  const existing=activeDraftFor(leadId,selObjective,selObjectiveLabel);
  if(existing){
    // `existing` is always non-closed here (activeDraftFor() excludes 'closed' by definition — the
    // DB trigger makes 'closed' terminal, see Phase 7.1's lifecycle_guard migration), so regenerating
    // never changes status: it only replaces content in place.
    const before={...existing};
    Object.assign(existing,{subject,body,model,evidence,messageHash:hash});
    rerender();
    const{error}=await sb.from('outreach_drafts').update(clientOutreachDraftToDb(existing)).eq('id',existing.id);
    if(error){Object.assign(existing,before);rollback('Failed to save the regenerated draft',error);return;}
  }else{
    const temp={id:'od_'+Date.now().toString(36),leadId,signalId:selSignalId,objective:selObjective,objectiveLabel:selObjectiveLabel,
      subject,body,status:'draft',evidence,messageHash:hash,model,createdAt:new Date(),updatedAt:new Date(),sentAt:null,repliedAt:null,closedAt:null};
    OUTREACH_DRAFTS.push(temp);
    const hist=addHistory(leadId,'outreach','Drafted outreach — '+OBJECTIVES[selObjective]+(selObjectiveLabel?' ('+selObjectiveLabel+')':'')+' — "'+subject+'"',{});
    rerender();
    const{data,error}=await sb.from('outreach_drafts').insert(clientOutreachDraftToDb(temp)).select().single();
    if(error){
      const i=OUTREACH_DRAFTS.indexOf(temp);if(i>=0)OUTREACH_DRAFTS.splice(i,1);
      removeHistoryRow(hist);
      // Phase 7.1 item 3: a concurrent request (another tab, a double-submit that slipped past the
      // in-flight guard) can win the race and insert first — the partial unique index then rejects
      // this one (Postgres code 23505). Rather than show a raw DB error, fetch the row that won and
      // adopt it, so the user ends up looking at the one active draft either way.
      if(error.code==='23505'){
        const{data:rows}=await sb.from('outreach_drafts').select('*').eq('lead_id',leadId).eq('objective',selObjective).neq('status','closed');
        const won=(rows||[]).find(r=>(r.objective_label||'')===(selObjectiveLabel||''));
        if(won){OUTREACH_DRAFTS.push(dbOutreachDraftToClient(won));dbError('A draft for this objective was just created elsewhere — showing that one instead.');rerender();return;}
      }
      rollback('Failed to save the draft',error);
      return;
    }
    temp.id=data.id;
  }
  if(warnings&&warnings.length)dbError(warnings.join(' '));
}

// Hand edits to the subject/body — explicit save on blur, same convention as saveLeadNotes().
export async function saveDraftEdits(id){
  const d=OUTREACH_DRAFTS.find(x=>x.id===id); if(!d)return;
  const subjEl=$('#od-subj'),bodyEl=$('#od-body'); if(!subjEl||!bodyEl)return;
  const subject=subjEl.value.trim(),body=bodyEl.value;
  if(subject===d.subject&&body===d.body)return;
  const before={subject:d.subject,body:d.body,messageHash:d.messageHash,model:d.model};
  d.subject=subject;d.body=body;d.model=null; // hand-edited — no longer attributable to one model call verbatim
  d.messageHash=await messageHash(subject,body);
  sb.from('outreach_drafts').update(clientOutreachDraftToDb(d)).eq('id',id).then(({error})=>{
    if(error){Object.assign(d,before);rollback('Failed to save your edits',error);}
  });
}

/* ---------------------------------------------------------------- lifecycle */
// Phase 7.1 item 2/3: validated here (mirrors the DB trigger — see ALLOWED_TRANSITIONS above) so an
// invalid or already-applied click shows a clear, specific message instead of a raw DB rejection, and
// so a double-click (the draft already at the target status) is a silent no-op rather than a second
// history row ("prevent duplicate history events").
function setStatus(id,patch,label){
  const d=OUTREACH_DRAFTS.find(x=>x.id===id); if(!d)return;
  if(patch.status){
    if(d.status===patch.status)return; // already there — most likely a double-click; nothing to do
    if(!(ALLOWED_TRANSITIONS[d.status]||[]).includes(patch.status)){
      dbError(`Can't move this outreach draft from "${STATUS_LABEL[d.status]||d.status}" to "${STATUS_LABEL[patch.status]||patch.status}".`);
      return;
    }
  }
  const before={...d};
  Object.assign(d,patch);
  const hist=addHistory(d.leadId,'outreach',label+' — "'+d.subject+'"',{});
  rerender();
  sb.from('outreach_drafts').update(clientOutreachDraftToDb(d)).eq('id',id).then(({error})=>{
    if(error){
      Object.assign(d,before);removeHistoryRow(hist);
      rollback('Failed to update this outreach draft',error.code==='22023'?{message:'that status change is not allowed'}:error);
    }
  });
}
export const markReviewed=id=>setStatus(id,{status:'reviewed'},'Marked reviewed');
export const markSent=id=>setStatus(id,{status:'sent',sentAt:new Date()},'Marked sent manually');
export const markReplied=id=>setStatus(id,{status:'replied',repliedAt:new Date()},'Marked replied');
export const closeDraft=id=>setStatus(id,{status:'closed',closedAt:new Date()},'Closed');
// Creates a real Follow-up (src/tasks.js's existing machinery — no parallel task system) and flips
// the draft to 'follow_up_due' at the same time. Phase 7.1 item 3: guarded so a double-click (or the
// button firing twice before the re-render disables it) can never create two follow-up tasks from the
// same draft — once the draft is already 'follow_up_due', this is a no-op.
export function createFollowUpFromDraft(id){
  const d=OUTREACH_DRAFTS.find(x=>x.id===id); if(!d||d.status==='follow_up_due')return;
  createTask({leadId:d.leadId,title:'Follow up — '+d.subject,description:'Outreach sent '+(d.sentAt?d.sentAt.toLocaleDateString():''),dueAt:new Date(Date.now()+3*86400000)});
  setStatus(id,{status:'follow_up_due'},'Follow-up scheduled from outreach');
}

/* ---------------------------------------------------------------- rendering */
function evidenceGroup(items,title){
  if(!items||!items.length)return '';
  return `<div style="margin-top:6px"><div style="font-size:10.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.04em">${esc(title)}</div>
    ${items.map(v=>`<div style="font-size:12px;margin-top:3px"><b>${esc(v.label)}:</b> ${esc(v.detail)}${v.sourceUrl?` · <a href="${escAttr(v.sourceUrl)}" target="_blank" rel="noopener" style="color:var(--dim)">source</a>`:''}</div>`).join('')}</div>`;
}
function contextPanelHtml(){
  if(ctxLoading)return `<div class="enrichnote">${ic('spark','#5C6E8A',12)} Checking the evidence…</div>`;
  if(!ctx)return `<div style="color:var(--dim);font-size:12px;margin-top:6px">Evidence hasn’t been checked yet for this objective.</div>`;
  if(ctx.error)return `<div class="enrichnote" style="color:#F87171">${ic('x','#F87171',12)} ${esc(ctx.error)}</div>`;
  const warn=(ctx.warnings||[]).map(w=>`<div class="compwarn">${esc(w)}</div>`).join('');
  return `${warn}
    <div style="font-size:11px;color:var(--dim);margin:6px 0">Evidence confidence ${esc(ctx.evidenceQuality)}/100${ctx.evidenceQuality<30?' — thin evidence; the draft will read cautiously rather than assert a diagnosis.':''}</div>
    ${evidenceGroup(ctx.verified,'Verified')}
    ${evidenceGroup(ctx.assessments,'LeadGrid’s internal assessment — not an external fact')}
    ${evidenceGroup(ctx.interpretations,'Your own notes — not independently verified')}
    ${ctx.unknown&&ctx.unknown.length?`<div style="font-size:11px;color:var(--dim);margin-top:6px">${ctx.unknown.map(esc).join(' ')}</div>`:''}`;
}
function lifecycleButtonsHtml(d,busy){
  const btn=(action,label,disabled)=>`<button class="btn ghost" style="padding:5px 10px;font-size:12px" data-action="${action}" data-id="${escAttr(d.id)}"${disabled?' disabled':''}>${esc(label)}</button>`;
  if(d.status==='draft')return btn('outreach-review','Mark reviewed')+btn('outreach-generate-active',busy?'Drafting…':'Regenerate',busy)+btn('outreach-close','Discard');
  if(d.status==='reviewed')return btn('outreach-sent','Mark sent manually')+btn('outreach-generate-active',busy?'Drafting…':'Regenerate',busy);
  if(d.status==='sent')return btn('outreach-replied','Mark replied')+btn('outreach-followup','Create follow-up')+btn('outreach-close','Close');
  if(d.status==='replied')return btn('outreach-followup','Create follow-up')+btn('outreach-close','Close');
  if(d.status==='follow_up_due')return btn('outreach-close','Close');
  return '<span style="font-size:11.5px;color:var(--dim)">Closed</span>';
}
function editorHtml(leadId,d){
  if(!d)return `<div style="color:var(--dim);font-size:12.5px;margin-top:10px">No draft yet for this objective.</div>`;
  const busy=isGenerating(d.leadId,d.objective,d.objectiveLabel);
  return `<input id="od-subj" class="emsubj" style="margin-top:10px" aria-label="Outreach subject" value="${escAttr(d.subject)}" data-on-focusout="outreach-save" data-id="${escAttr(d.id)}">
    <textarea id="od-body" class="embody" rows="13" aria-label="Outreach message body" data-on-focusout="outreach-save" data-id="${escAttr(d.id)}">${esc(d.body)}</textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center">
      ${lifecycleButtonsHtml(d,busy)}
      <span id="od-status" style="font-size:11px;color:var(--dim)">${d.model?esc(d.model)+' · ':''}status: ${esc(STATUS_LABEL[d.status]||d.status)}</span>
    </div>`;
}
function pastOutreachHtml(leadId,activeId){
  const rows=draftsForLead(leadId).filter(d=>d.id!==activeId);
  if(!rows.length)return '';
  return `<div style="margin-top:12px"><div class="st" style="font-size:12px">Other outreach for this lead</div>
    ${rows.slice(0,6).map(d=>`<div class="histrow" style="align-items:center">
      <span class="histdot" style="background:#2DD4BF"></span>
      <div class="histbody" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <div style="flex:1;min-width:150px">
          <b style="font-size:12px">${esc(d.objective==='custom'?(d.objectiveLabel||'Custom'):(OBJECTIVES[d.objective]||d.objective))}</b>
          <div style="font-size:11px;color:var(--dim)">${esc(STATUS_LABEL[d.status]||d.status)} · ${esc(timeAgo(d.updatedAt))}</div>
        </div>
        <button class="btn ghost" style="padding:4px 9px;font-size:11.5px" data-action="outreach-view" data-id="${escAttr(leadId)}" data-objective="${escAttr(d.objective)}" data-label="${escAttr(d.objectiveLabel||'')}" data-signal="${escAttr(d.signalId||'')}">View</button>
      </div></div>`).join('')}</div>`;
}
export function viewDraft(leadId,objective,objectiveLabel,signalId){
  selObjective=objective; selObjectiveLabel=objectiveLabel||''; selSignalId=signalId||null; ctx=null;
  rerender();
}

// The drawer's "Outreach" section — objective picker, an optional "ground this in a detected
// signal" row, the evidence panel, the active draft's editor + lifecycle buttons, and a compact list
// of this lead's other outreach.
export function outreachSectionHtml(l){
  resetSelection(l);
  const openSignals=signalsForLead(l.id).filter(s=>s.status==='new');
  const active=activeDraftFor(l.id,selObjective,selObjectiveLabel);
  const objOptions=(ctx&&Array.isArray(ctx.suggestedObjectives)&&ctx.suggestedObjectives.length?ctx.suggestedObjectives:PICKABLE)
    .map(k=>`<option value="${escAttr(k)}"${selObjective===k?' selected':''}>${esc(OBJECTIVES[k])}</option>`).join('');
  const signalRow=openSignals.length?`<div style="display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap">
      <span style="font-size:11.5px;color:var(--dim)">Ground in a detected change:</span>
      <select class="emsubj" style="width:auto;margin:0;flex:1;min-width:160px" data-on-change="outreach-signal" data-id="${escAttr(l.id)}">
        <option value="">— none —</option>
        ${openSignals.map(s=>`<option value="${escAttr(s.id)}"${selSignalId===s.id?' selected':''}>${esc(s.summary)}</option>`).join('')}
      </select></div>`:'';
  const customRow=selObjective==='custom'?`<input class="emsubj" style="margin-top:8px" aria-label="Custom objective description" placeholder="Describe the objective (e.g. “partnership on their new location”)" value="${escAttr(selObjectiveLabel)}" data-on-focusout="outreach-custom" data-id="${escAttr(l.id)}">`:'';
  const busy=isGenerating(l.id,selObjective,selObjectiveLabel);
  return `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <select class="emsubj" style="width:auto;margin:0;min-width:200px" aria-label="Outreach objective" data-on-change="outreach-objective" data-id="${escAttr(l.id)}">
        ${objOptions}${selObjective==='monitoring_signal'?`<option value="monitoring_signal" selected>${esc(OBJECTIVES.monitoring_signal)}</option>`:''}<option value="custom"${selObjective==='custom'?' selected':''}>${esc(OBJECTIVES.custom)}</option>
      </select>
      <button class="btn ghost" style="padding:7px 12px;font-size:12.5px" data-action="outreach-check" data-id="${escAttr(l.id)}">Check evidence</button>
      <button class="btn" style="padding:7px 12px;font-size:12.5px" data-action="outreach-generate" data-id="${escAttr(l.id)}"${busy?' disabled':''}>${ic('spark','#fff',13)} ${busy?'Drafting…':'Generate draft'}</button>
    </div>
    ${signalRow}${customRow}
    <div style="margin-top:8px">${contextPanelHtml()}</div>
    ${editorHtml(l.id,active)}
    ${pastOutreachHtml(l.id,active&&active.id)}`;
}
