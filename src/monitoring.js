// Phase 6: Opportunity Monitoring — client side. The scheduled check itself runs server-side
// (api/monitor-run.js -> server/monitoring.js); this module only owns the user-facing pieces: the
// per-lead monitoring toggle/settings, the detected-signal list, and dismiss/convert actions. Config
// (`lead_monitors`) and signal status changes (`lead_signals`) go straight browser->Supabase under
// RLS, the same optimistic-write-then-persist shape as src/tasks.js — no server route needed for
// either, since neither touches a secret or costs money.
import {leadById,esc,escAttr,timeAgo} from './helpers.js';
import {LEAD_MONITORS,LEAD_SIGNALS,state} from './state.js';
import {sb,dbError} from './sb.js';
import {createTask} from './tasks.js';
import {ic} from './icons.js';
import {updateBadges,render} from './router.js';
import {openLead} from './drawer.js';

// Mirrors SIGNAL_CATEGORIES / DEFAULT_SIGNAL_TYPES in server/monitoring.js and the
// `lead_signals_category_check` constraint — see that file's header for why there's no shared
// module between server/ (Node) and src/ (browser) here, same as opportunityScore.js.
export const SIGNAL_CATEGORIES=['website_down','website_recovered','website_changed','booking_link_added','social_profile_added'];
export const SIGNAL_LABELS={website_down:'Website went down',website_recovered:'Website back online',website_changed:'Website content changed',booking_link_added:'Added online booking',social_profile_added:'New social profile found'};
const DEFAULT_SIGNAL_TYPES=[...SIGNAL_CATEGORIES];
const DEFAULT_MIN_SIGNIFICANCE=50;
const DEFAULT_COOLDOWN_DAYS=7;

export function dbMonitorToClient(r){
  return{id:r.id,leadId:r.lead_id,enabled:r.enabled,frequency:r.frequency,
    signalTypes:Array.isArray(r.signal_types)?r.signal_types:DEFAULT_SIGNAL_TYPES,
    minSignificance:r.min_significance,cooldownDays:r.cooldown_days,
    lastCheckedAt:r.last_checked_at?new Date(r.last_checked_at):null,
    lastSuccessAt:r.last_success_at?new Date(r.last_success_at):null,
    nextCheckAt:r.next_check_at?new Date(r.next_check_at):null,
    consecutiveFailures:r.consecutive_failures||0,lastError:r.last_error||null};
}
export function dbSignalToClient(r){
  return{id:r.id,leadId:r.lead_id,category:r.category,summary:r.summary,evidence:r.evidence||'',
    sourceUrl:r.source_url||null,significance:r.significance,fingerprint:r.fingerprint,status:r.status,
    detectedAt:new Date(r.detected_at),resolvedAt:r.resolved_at?new Date(r.resolved_at):null};
}

export const monitorForLead=leadId=>LEAD_MONITORS.find(m=>m.leadId===leadId)||null;
export const isMonitored=leadId=>{const m=monitorForLead(leadId);return Boolean(m&&m.enabled);};
export const signalsForLead=leadId=>LEAD_SIGNALS.filter(s=>s.leadId===leadId).sort((a,b)=>b.detectedAt-a.detectedAt);
// "Needs your attention": newest-first among undismissed, un-converted signals across every lead —
// this is what the Dashboard card and the Follow-ups badge logic would both read from.
export const newSignals=()=>LEAD_SIGNALS.filter(s=>s.status==='new'&&leadById(s.leadId)).sort((a,b)=>b.significance-a.significance||b.detectedAt-a.detectedAt);

function rerenderAfter(leadId){
  updateBadges();render(state.view);
  if(document.querySelector('#drawer.open'))openLead(leadId);
}

// Enabling a never-before-monitored lead inserts a fresh row (defaults: weekly, every signal type,
// significance >=50 — conservative, so day one doesn't flood anyone with low-value alerts).
// Re-enabling one that already exists just flips `enabled` back on; its fingerprint/schedule state
// is left alone, so disabling and re-enabling doesn't force an immediate re-check or lose history.
export function toggleMonitoring(leadId){
  const existing=monitorForLead(leadId);
  if(existing){
    const was=existing.enabled;
    existing.enabled=!was;
    rerenderAfter(leadId);
    sb.from('lead_monitors').update({enabled:existing.enabled}).eq('id',existing.id).then(({error})=>{
      if(error){existing.enabled=was;rollback('Failed to update monitoring',error,leadId);}
    });
    return;
  }
  const temp={id:'m_'+Date.now().toString(36),leadId,enabled:true,frequency:'weekly',
    signalTypes:DEFAULT_SIGNAL_TYPES,minSignificance:DEFAULT_MIN_SIGNIFICANCE,cooldownDays:DEFAULT_COOLDOWN_DAYS,
    lastCheckedAt:null,lastSuccessAt:null,nextCheckAt:new Date(),consecutiveFailures:0,lastError:null};
  LEAD_MONITORS.push(temp);
  rerenderAfter(leadId);
  sb.from('lead_monitors').insert({lead_id:leadId,enabled:true,frequency:'weekly',signal_types:DEFAULT_SIGNAL_TYPES,
    min_significance:DEFAULT_MIN_SIGNIFICANCE,cooldown_days:DEFAULT_COOLDOWN_DAYS}).select().single().then(({data,error})=>{
    if(error){
      const i=LEAD_MONITORS.indexOf(temp);if(i>=0)LEAD_MONITORS.splice(i,1);
      rollback('Failed to turn on monitoring',error,leadId);
      return;
    }
    temp.id=data.id;
  });
}

export function saveMonitorSettings(leadId,{frequency,signalTypes,minSignificance}){
  const m=monitorForLead(leadId);
  if(!m)return;
  const before={frequency:m.frequency,signalTypes:m.signalTypes,minSignificance:m.minSignificance};
  if(frequency)m.frequency=frequency;
  if(Array.isArray(signalTypes))m.signalTypes=signalTypes.filter(t=>SIGNAL_CATEGORIES.includes(t));
  if(minSignificance!=null){const n=Number(minSignificance);if(Number.isFinite(n))m.minSignificance=Math.max(0,Math.min(100,Math.round(n)));}
  rerenderAfter(leadId);
  sb.from('lead_monitors').update({frequency:m.frequency,signal_types:m.signalTypes,min_significance:m.minSignificance}).eq('id',m.id).then(({error})=>{
    if(error){Object.assign(m,before);rollback('Failed to save monitoring settings',error,leadId);}
  });
}

function rollback(msg,error,leadId){
  dbError(msg+' — '+error.message+' (the change was undone)');
  rerenderAfter(leadId);
}

export function dismissSignal(id){
  const s=LEAD_SIGNALS.find(x=>x.id===id);if(!s)return;
  const before={status:s.status,resolvedAt:s.resolvedAt};
  s.status='dismissed';s.resolvedAt=new Date();
  rerenderAfter(s.leadId);
  sb.from('lead_signals').update({status:'dismissed',resolved_at:s.resolvedAt.toISOString()}).eq('id',id).then(({error})=>{
    if(error){Object.assign(s,before);rollback('Failed to dismiss',error,s.leadId);}
  });
}

// Converts a detected signal straight into a Follow-up (src/tasks.js) due tomorrow, so acting on it
// uses the exact same follow-up machinery as everything else in the CRM — no parallel task system.
export function convertSignalToTask(id){
  const s=LEAD_SIGNALS.find(x=>x.id===id);if(!s)return;
  const before={status:s.status,resolvedAt:s.resolvedAt};
  s.status='converted';s.resolvedAt=new Date();
  const dueAt=new Date(Date.now()+86400000);
  createTask({leadId:s.leadId,title:s.summary,description:s.evidence,dueAt});
  rerenderAfter(s.leadId);
  sb.from('lead_signals').update({status:'converted',resolved_at:s.resolvedAt.toISOString()}).eq('id',id).then(({error})=>{
    if(error){Object.assign(s,before);rollback('Failed to convert to a follow-up',error,s.leadId);}
  });
}

/* ---------------------------------------------------------------- rendering ---------------------------------------------------------------- */

function statusLine(m){
  if(!m)return 'Not monitored.';
  if(!m.enabled)return 'Monitoring is off.';
  const parts=[];
  if(m.lastCheckedAt)parts.push('last checked '+timeAgo(m.lastCheckedAt));
  else parts.push('not checked yet');
  if(m.consecutiveFailures>0)parts.push(`<span style="color:#F87171">${m.consecutiveFailures} failed check${m.consecutiveFailures===1?'':'s'} in a row</span>`);
  return parts.join(' · ');
}

function signalRow(s){
  const lead=leadById(s.leadId);
  const acts=s.status==='new'
    ?`<button class="btn ghost" style="padding:4px 9px;font-size:11.5px" data-action="signal-outreach" data-id="${escAttr(s.id)}">${ic('spark','',12)} Draft outreach</button>
      <button class="btn ghost" style="padding:4px 9px;font-size:11.5px" data-action="signal-convert" data-id="${escAttr(s.id)}">${ic('plus','',12)} Follow up</button>
      <button class="btn ghost" style="padding:4px 9px;font-size:11.5px;color:#F87171" data-action="signal-dismiss" data-id="${escAttr(s.id)}">Dismiss</button>`
    :`<span style="font-size:11px;color:var(--dim)">${s.status==='converted'?'Converted to follow-up':'Dismissed'}</span>`;
  return `<div class="histrow" style="align-items:center">
    <span class="histdot" style="background:${s.significance>=60?'#F87171':s.significance>=40?'#F5A524':'#7C8AA0'}"></span>
    <div class="histbody" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <div style="flex:1;min-width:160px">
        <b style="font-size:12.5px">${esc(s.summary)}</b>
        ${lead?`<div style="font-size:11.5px;color:var(--dim);cursor:pointer" data-action="open-lead" data-id="${escAttr(lead.id)}">${esc(lead.name)} · ${timeAgo(s.detectedAt)}</div>`:''}
        ${s.evidence?`<div style="font-size:11.5px;color:var(--muted);margin-top:2px">${esc(s.evidence)}</div>`:''}
      </div>
      <div style="display:flex;gap:6px;align-items:center">${acts}</div>
    </div>
  </div>`;
}

// Compact monitoring section for the lead drawer: on/off toggle, a mini settings row when on, and
// this lead's own signal history (new ones first).
export function monitoringSectionHtml(l){
  const m=monitorForLead(l.id);
  const sigs=signalsForLead(l.id);
  const lid=escAttr(l.id);
  const toggle=`<button class="btn ${m&&m.enabled?'':'ghost'}" data-action="toggle-monitor" data-id="${lid}">${ic(m&&m.enabled?'check':'spark','',13)} ${m&&m.enabled?'Monitoring on':'Monitor this lead'}</button>`;
  const settings=m&&m.enabled?`<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center">
      <select class="emsubj" style="width:110px;margin:0" data-on-change="monitor-frequency" data-id="${lid}">
        <option value="daily"${m.frequency==='daily'?' selected':''}>Daily</option>
        <option value="weekly"${m.frequency==='weekly'?' selected':''}>Weekly</option>
      </select>
      <label style="font-size:11.5px;color:var(--dim);display:flex;gap:6px;align-items:center">Min. significance
        <input type="number" min="0" max="100" step="5" class="emsubj" style="width:60px;margin:0" value="${escAttr(m.minSignificance)}" data-on-change="monitor-threshold" data-id="${lid}">
      </label>
    </div>`:'';
  return `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${toggle}</div>
    <div style="font-size:11.5px;color:var(--dim);margin-top:6px">${statusLine(m)}</div>
    ${settings}
    ${sigs.length?`<div style="margin-top:10px">${sigs.map(signalRow).join('')}</div>`:(m&&m.enabled?'<div style="color:var(--dim);font-size:12.5px;margin-top:8px">No changes detected yet.</div>':'')}`;
}

// Dashboard-wide "new opportunities" card: every undismissed, unconverted signal across all leads.
export function signalsCardHtml(){
  const sigs=newSignals();
  if(!sigs.length)return '<div style="color:var(--dim);font-size:13px">No new opportunity signals right now.</div>';
  return `<div class="feed">${sigs.slice(0,8).map(signalRow).join('')}</div>`;
}
