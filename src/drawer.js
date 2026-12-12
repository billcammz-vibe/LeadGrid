// Lead detail drawer + the shared confirm modal.
import {$,leadById,repById,pill,scorePill,opportunityLine,opportunityDims,gapChips,esc,escAttr,safeHref,timeAgo} from './helpers.js';
import {STAGES,SETTINGS} from './state.js';
import {ic} from './icons.js';
import {aiScaffold,renderAI,setCurLead,regenEmail,refreshReviewSummary,sendGmail,sendDefault,copyEmail,checkEmailFooter} from './outreach.js';
import {deleteLead,auditLeadSite,setStage,saveLeadNotes,saveLeadNextAction,saveLeadValue,pickLeadPackage} from './data.js';
import {delegate} from './actions.js';
import {historyFor,HISTORY_KINDS,LOGGABLE_KINDS,addHistory} from './history.js';
import {tasksForLead,openTaskModal,completeTask,cancelTask,rescheduleTask} from './tasks.js';
import {consentSectionHtml,saveConsentFromDrawer,suppressFromDrawer} from './compliance.js';
import {monitoringSectionHtml,toggleMonitoring,saveMonitorSettings,dismissSignal,convertSignalToTask} from './monitoring.js';
import {outreachSectionHtml,pickObjective,setCustomLabel,pickSignal,checkEvidence,generateDraft,saveDraftEdits,
  markReviewed,markSent,markReplied,closeDraft,createFollowUpFromDraft,viewDraft} from './outreachDrafts.js';

// Website row in Details: link + (once checked) a compact speed/mobile/HTTPS/booking readout,
// plus a Check now / Re-check / Retry action. PageSpeed audits are slow, so this is on-demand,
// not automatic — the Finder pre-runs it for search results when its own toggle is on.
function siteRow(l){
  if(!l.website||!l.web)return 'None — opportunity';
  const label=esc(String(l.web).replace('https://',''));
  const href=safeHref(l.web);
  const link=href?`<a class="tlink" href="${escAttr(href)}" target="_blank" rel="noopener">${label}</a>`:label;
  const id=escAttr(l.id);
  const a=l.siteAudit;
  if(!a)return `${link}<div style="margin-top:4px"><a data-action="audit-site" data-id="${id}" style="font-size:12px;cursor:pointer">${ic('spark','#4D9FFF',11)} Check site quality</a></div>`;
  if(a.error)return `${link}<div style="margin-top:4px;font-size:12px;color:#F87171">Check failed — ${esc(a.error)} · <a data-action="audit-site" data-id="${id}" style="cursor:pointer">Retry</a></div>`;
  const ok=t=>`<span style="color:var(--won)">${t}</span>`, bad=t=>`<span style="color:#F87171">${t}</span>`;
  const parts=[
    a.speedScore!=null?(a.speedScore<50?bad('Speed '+esc(a.speedScore)+'/100'):ok('Speed '+esc(a.speedScore)+'/100')):null,
    a.mobileOk===false?bad('Not mobile-friendly'):a.mobileOk===true?ok('Mobile-friendly'):null,
    a.httpsOk===false?bad('No HTTPS'):a.httpsOk===true?ok('HTTPS'):null,
    a.hasBooking===false?bad('No booking link'):a.hasBooking===true?ok('Has booking link'):null,
  ].filter(Boolean).join(' · ');
  return `${link}<div style="margin-top:4px;font-size:12px">${parts}<div style="margin-top:2px"><a data-action="audit-site" data-id="${id}" style="cursor:pointer;color:var(--dim)">Re-check</a></div></div>`;
}

// Compact follow-up list for the drawer (the full Overdue/Upcoming/Completed view is src/tasks.js;
// this just shows this one lead's tasks with the same complete/reschedule/cancel actions).
function followUpsHtml(l){
  const tasks=tasksForLead(l.id);
  const lid=escAttr(l.id);
  const rows=tasks.map(t=>{
    const overdue=t.status==='open'&&t.dueAt.getTime()<Date.now();
    const when=t.status==='open'
      ?(overdue?`<span style="color:#F87171;font-weight:600">Overdue — ${esc(t.dueAt.toLocaleDateString())}</span>`:esc(t.dueAt.toLocaleDateString()))
      :(t.status==='done'?'Done · ':'Cancelled · ')+esc(timeAgo(t.completedAt));
    const acts=t.status==='open'
      ?`<button class="btn ghost" style="padding:4px 9px;font-size:11.5px" data-action="task-complete" data-id="${escAttr(t.id)}">${ic('check','',12)}</button>
        <input type="date" style="width:110px;background:var(--ink);border:1px solid var(--line);border-radius:7px;padding:4px 6px;font-size:11.5px;color:var(--text)" data-on-change="task-reschedule" data-id="${escAttr(t.id)}" value="${escAttr(t.dueAt.toISOString().slice(0,10))}">
        <button class="btn ghost" style="padding:4px 9px;font-size:11.5px;color:#F87171" data-action="task-cancel" data-id="${escAttr(t.id)}">Cancel</button>`
      :'';
    return `<div class="histrow" style="align-items:center"><span class="histdot" style="background:${overdue?'#F87171':'#F5A524'}"></span><div class="histbody" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><div style="flex:1;min-width:140px"><b style="font-size:12.5px">${esc(t.title)}</b><div style="font-size:11.5px">${when}</div></div><div style="display:flex;gap:6px;align-items:center">${acts}</div></div></div>`;
  }).join('');
  return `${rows||'<div style="color:var(--dim);font-size:12.5px;margin-bottom:10px">No follow-ups scheduled.</div>'}
    <button class="btn ghost" style="margin-top:8px" data-action="new-task" data-id="${lid}">${ic('plus','',13)} New follow-up</button>`;
}

let curDrawerLeadId=null;
function logActivity(id){
  const kindEl=$('#log-kind'),bodyEl=$('#log-body');
  if(!kindEl||!bodyEl)return;
  const kind=kindEl.value,body=bodyEl.value.trim();
  if(!body)return;
  addHistory(id,kind,body,{});
  openLead(id);
}
export function openLead(id){
  const l=leadById(id),r=repById(l.rep);
  curDrawerLeadId=id;
  setCurLead(id);
  const flow=STAGES.filter(s=>s.id!=='lost');
  const nextAtVal=l.nextActionAt?String(l.nextActionAt).slice(0,10):'';
  const hist=historyFor(l.id);
  const lid=escAttr(l.id);
  $('#drawerbody').innerHTML=`
    <div class="dhead">
      <button class="x" data-action="close-drawer" aria-label="Close">${ic('x')}</button>
      <div class="dcat">${esc(l.cat)} · ${esc(l.city)}</div>
      <h2>${esc(l.name)} ${l.hot?'<span class="hotchip">Hot</span>':''}</h2>
      <div class="dmeta">${pill(l.stage)} <span class="cat">★ ${esc(l.rating)} (${esc(l.reviewCount)})</span> ${scorePill(l.opportunityScore!=null?l.opportunityScore:l.score,opportunityLine(l.opportunity))}</div>
      ${l.gaps&&l.gaps.length?`<div class="dmeta" style="margin-top:6px">${gapChips(l)}</div>`:''}
    </div>
    <div class="dbody">
      ${aiScaffold()}
      <div class="dsec" id="consent-sec">${consentSectionHtml(l)}</div>
      <div class="dsec"><div class="st">Stage &amp; actions</div>
        <div class="stageflow">${flow.map(s=>`<button class="${l.stage===s.id?'on':''}" style="${l.stage===s.id?'background:'+s.color+';border-color:'+s.color:''}" data-action="set-stage" data-id="${lid}" data-stage="${escAttr(s.id)}">${s.name}</button>`).join('')}</div>
        <div class="dacts">
          <button class="btn" data-action="call" data-tel="${escAttr((l.phone||'').replace(/[^\d+]/g,''))}"${l.phone?'':' disabled style="opacity:.5;cursor:not-allowed"'}>${ic('phone','#fff')} Call</button>
          ${l.stage==='lost'
            ? `<button class="btn ghost" data-action="set-stage" data-id="${lid}" data-stage="new">${ic('spark')} Reopen</button>`
            : `<button class="btn ghost" data-action="set-stage" data-id="${lid}" data-stage="lost" style="color:#F87171">Mark lost</button>`}
        </div>
      </div>
      <div class="dsec"><div class="st">Notes &amp; next step</div>
        <textarea id="lead-notes" class="embody" rows="4" placeholder="Anything worth remembering about this lead…" data-on-focusout="save-notes" data-id="${lid}">${esc(l.notes||'')}</textarea>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
          <input id="lead-next" class="emsubj" style="flex:1;min-width:180px" placeholder="Next action — e.g. Call back re: mockup" value="${escAttr(l.nextAction||'')}" data-on-focusout="save-next" data-id="${lid}">
          <input id="lead-next-at" type="date" class="emsubj" style="width:150px" value="${escAttr(nextAtVal)}" data-on-change="save-next" data-id="${lid}">
        </div>
      </div>
      <div class="dsec"><div class="st">Deal value</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="lead-pkg" class="emsubj" style="flex:1;min-width:170px;margin:0" data-on-change="pick-package" data-id="${lid}">
            <option value="">Custom amount</option>${SETTINGS.packages.map(p=>`<option value="${escAttr(p.id)}"${l.value!=null&&Number(l.value)===p.price?' selected':''}>${esc(p.name)} — $${esc(p.price.toLocaleString())}</option>`).join('')}
          </select>
          <span style="display:flex;align-items:center;gap:4px"><b>$</b><input id="lead-value" type="number" min="0" step="1" class="emsubj" style="width:130px;margin:0" placeholder="Amount" value="${escAttr(l.value!=null?l.value:'')}" data-on-change="save-value" data-id="${lid}"></span>
        </div>
        <div id="lead-value-hint" class="enrichnote" style="${l.value!=null?'display:none':''}">Unvalued — not counted in pipeline totals. ${SETTINGS.packages.length?'':'Add service packages in Settings to pick one here, or type an amount.'}</div>
      </div>
      <div class="dsec"><div class="st">Follow-ups</div>
        ${followUpsHtml(l)}
      </div>
      <div class="dsec"><div class="st">Opportunity monitoring</div>
        ${monitoringSectionHtml(l)}
      </div>
      <div class="dsec"><div class="st">Outreach</div>
        ${outreachSectionHtml(l)}
      </div>
      <div class="dsec"><div class="st">History</div>
        <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <select id="log-kind" class="emsubj" style="width:110px;margin:0">${LOGGABLE_KINDS.map(k=>`<option value="${escAttr(k)}">${esc((HISTORY_KINDS[k]||{}).label||k)}</option>`).join('')}</select>
          <input id="log-body" class="emsubj" style="flex:1;min-width:150px;margin:0" placeholder="What happened?">
          <button class="btn ghost" style="padding:9px 14px" data-action="log-activity" data-id="${lid}">${ic('plus','',13)} Log</button>
        </div>
        ${hist.length
          ? `<div class="histlog">${hist.map(h=>{const k=HISTORY_KINDS[h.kind]||{color:'#7C8AA0'};return `<div class="histrow"><span class="histdot" style="background:${k.color}"></span><div class="histbody">${esc(h.body)}<time>${timeAgo(h.at)}</time></div></div>`;}).join('')}</div>`
          : '<div style="color:var(--dim);font-size:12.5px">No activity yet.</div>'}
      </div>
      <div class="dsec"><div class="st">Details</div>
        <div class="kv2">
          <div><div class="k">Opportunity score</div><div class="v">${scorePill(l.opportunityScore!=null?l.opportunityScore:l.score,opportunityLine(l.opportunity))}${l.opportunityScore==null?'<div style="color:var(--dim);font-size:11px;margin-top:2px">Legacy sales score — open and re-save this lead to compute a breakdown.</div>':''}</div></div>
          ${l.opportunity?`<div><div class="k">Breakdown</div><div class="v" style="font-size:12.5px;line-height:1.6">${esc(l.opportunity.category)}${l.opportunity.preliminary?' <span style="color:var(--dim)">(preliminary)</span>':''}<br><span style="color:var(--dim)">${esc(l.opportunity.explanation)}</span><br><span class="mono" style="color:var(--dim);font-size:11px">${esc(opportunityDims(l.opportunity))}</span></div></div>`:''}
          <div><div class="k">Owner / Rep</div><div class="v">${r?esc(r.name):'Unassigned'}</div></div>
          <div><div class="k">Phone</div><div class="v mono">${esc(l.phone||'—')}</div></div>
          <div><div class="k">Address</div><div class="v" style="font-size:12.5px">${esc(l.street||'—')}, ${esc(l.city)} ${esc(l.postal||'')}</div></div>
          <div><div class="k">Website</div><div class="v">${siteRow(l)}</div></div>
        </div>
      </div>
      <div class="dsec"><button class="btn danger-ghost" style="width:100%;justify-content:center" data-action="delete-lead" data-id="${lid}">${ic('trash')} Delete lead</button></div>
    </div>`;
  renderAI(l);
  $('#drawer').classList.add('open');
}
export function closeDrawer(){$('#drawer').classList.remove('open');}

/* ---- delete + confirm ---- */
let _confirmCb=null;
export function openConfirm(html,cb){_confirmCb=cb;$('#confirmMsg').innerHTML=html;$('#confirmModal').classList.add('open');}
export function closeConfirm(){$('#confirmModal').classList.remove('open');_confirmCb=null;}
export function doConfirm(){const cb=_confirmCb;_confirmCb=null;$('#confirmModal').classList.remove('open');if(cb)cb();}
export function askDeleteLead(id){const l=leadById(id);if(!l)return;openConfirm(`Delete <b>${esc(l.name)}</b> from your CRM?<br><span style="color:var(--muted);font-size:12.5px">This removes the lead and its history. It can’t be undone.</span>`,()=>deleteLead(id));}

// The drawer and the confirm dialog live in index.html and are re-filled, never replaced, so they
// get their listeners once. The drawer's outreach panel (outreach.js) is part of the same container.
delegate($('#drawer'),{
  'close-drawer':()=>closeDrawer(),
  'audit-site':({id})=>auditLeadSite(id),
  'set-stage':({id,data})=>setStage(id,data.stage),
  'call':({data})=>{if(/^\+?\d+$/.test(data.tel||''))window.location.href='tel:'+data.tel;},
  'delete-lead':({id})=>askDeleteLead(id),
  'regen-email':()=>regenEmail(),
  'refresh-reviews':()=>refreshReviewSummary(),
  'send-gmail':()=>sendGmail(),
  'send-default':()=>sendDefault(),
  'copy-email':()=>copyEmail(),
  'save-consent':({id})=>saveConsentFromDrawer(id),
  'suppress-lead':({id})=>suppressFromDrawer(id).then(()=>{const l=leadById(id);if(l)regenEmail();}),
  'goto-compliance':()=>{closeDrawer();const a=document.querySelector('#nav a[data-view="compliance"]');if(a)a.click();},
  'new-task':({id})=>openTaskModal(id),
  'task-complete':({id})=>{completeTask(id);if($('#drawer').classList.contains('open'))openLead(curDrawerLeadId);},
  'task-cancel':({id})=>{cancelTask(id);if($('#drawer').classList.contains('open'))openLead(curDrawerLeadId);},
  'log-activity':({id})=>logActivity(id),
  'toggle-monitor':({id})=>toggleMonitoring(id),
  'signal-dismiss':({id})=>dismissSignal(id),
  'signal-convert':({id})=>convertSignalToTask(id),
  'open-lead':({id})=>openLead(id),
  'outreach-check':({id})=>checkEvidence(id),
  'outreach-generate':({id})=>generateDraft(id),
  'outreach-generate-active':()=>generateDraft(curDrawerLeadId),
  'outreach-review':({data})=>markReviewed(data.id),
  'outreach-sent':({data})=>markSent(data.id),
  'outreach-replied':({data})=>markReplied(data.id),
  'outreach-close':({data})=>closeDraft(data.id),
  'outreach-followup':({data})=>createFollowUpFromDraft(data.id),
  'outreach-view':({data})=>viewDraft(data.id,data.objective,data.label,data.signal),
});
delegate($('#drawer'),{'check-footer':()=>checkEmailFooter()},'input','on-input');
delegate($('#drawer'),{'save-notes':({id})=>saveLeadNotes(id),'save-next':({id})=>saveLeadNextAction(id),
  'outreach-custom':({id,el})=>setCustomLabel(id,el.value),
  'outreach-save':({data})=>saveDraftEdits(data.id),
}, 'focusout','on-focusout');
delegate($('#drawer'),{'save-next':({id})=>saveLeadNextAction(id),'pick-package':({id})=>pickLeadPackage(id),'save-value':({id})=>saveLeadValue(id),
  'task-reschedule':({id,el})=>{const[y,m,d]=el.value.split('-').map(Number);rescheduleTask(id,new Date(y,m-1,d,9,0,0,0));if($('#drawer').classList.contains('open'))openLead(curDrawerLeadId);},
  'monitor-frequency':({id,el})=>saveMonitorSettings(id,{frequency:el.value}),
  'monitor-threshold':({id,el})=>saveMonitorSettings(id,{minSignificance:el.value}),
  'outreach-objective':({id,el})=>pickObjective(id,el.value),
  'outreach-signal':({id,el})=>pickSignal(id,el.value),
}, 'change','on-change');
delegate($('#confirmModal'),{'close-confirm':()=>closeConfirm(),'do-confirm':()=>doConfirm()});
