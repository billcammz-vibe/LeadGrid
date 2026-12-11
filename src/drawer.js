// Lead detail drawer + the shared confirm modal.
import {$,leadById,repById,pill,scorePill,opportunityLine,opportunityDims,gapChips,esc,escAttr,safeHref,timeAgo} from './helpers.js';
import {STAGES,SETTINGS} from './state.js';
import {ic} from './icons.js';
import {aiScaffold,renderAI,setCurLead,regenEmail,refreshReviewSummary,sendGmail,sendDefault,copyEmail,checkEmailFooter} from './outreach.js';
import {deleteLead,auditLeadSite,setStage,saveLeadNotes,saveLeadNextAction,saveLeadValue,pickLeadPackage} from './data.js';
import {delegate} from './actions.js';
import {historyFor,HISTORY_KINDS} from './history.js';
import {consentSectionHtml,saveConsentFromDrawer,suppressFromDrawer} from './compliance.js';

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

export function openLead(id){
  const l=leadById(id),r=repById(l.rep);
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
      <div class="dsec"><div class="st">History</div>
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
});
delegate($('#drawer'),{'check-footer':()=>checkEmailFooter()},'input','on-input');
delegate($('#drawer'),{'save-notes':({id})=>saveLeadNotes(id),'save-next':({id})=>saveLeadNextAction(id)},'focusout','on-focusout');
delegate($('#drawer'),{'save-next':({id})=>saveLeadNextAction(id),'pick-package':({id})=>pickLeadPackage(id),'save-value':({id})=>saveLeadValue(id)},'change','on-change');
delegate($('#confirmModal'),{'close-confirm':()=>closeConfirm(),'do-confirm':()=>doConfirm()});
