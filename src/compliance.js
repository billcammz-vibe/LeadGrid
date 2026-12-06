// Consent log + suppression list: data access, the Compliance view, and the consent block in the lead
// drawer. Pure matching/parsing lives in suppress.js. Nothing here sends email; it records what you tell
// it and stops LeadGrid drafting to addresses you have suppressed (see docs/COMPLIANCE.md for the limits).
//
// Writes are NOT optimistic: a compliance record that failed to save must not look saved, so the UI only
// changes after the database accepts the row.
import {$,esc,escAttr,leadById,timeAgo} from './helpers.js';
import {LEADS,SUPPRESSIONS,CONSENT,complianceStatus} from './state.js';
import {sb,dbError} from './sb.js';
import {addHistory} from './history.js';
import {openConfirm} from './drawer.js';
import {delegate} from './actions.js';
import {REASONS,BASES,normAddress,isEmail,isDomainEntry,matchSuppression,parseAddresses,consentFor,
  dbSuppressionToClient,dbConsentToClient,toCsv} from './suppress.js';

/* ---- data ---- */
export async function loadCompliance(){
  try{
    const [s,c]=await Promise.all([
      sb.from('suppressions').select('*').order('created_at'),
      sb.from('consent_records').select('*').order('created_at'),
    ]);
    if(s.error)throw s.error;
    if(c.error)throw c.error;
    SUPPRESSIONS.length=0; SUPPRESSIONS.push(...s.data.map(dbSuppressionToClient));
    CONSENT.length=0; CONSENT.push(...c.data.map(dbConsentToClient));
    complianceStatus.loaded=true; complianceStatus.error='';
  }catch(err){
    // Most likely the consent/suppression migration hasn't been applied yet. Say so on the Compliance
    // page (and block nothing silently: the server also refuses to draft when it can't read the list).
    complianceStatus.loaded=false; complianceStatus.error=err.message||String(err);
    console.warn('[compliance] could not load the suppression list / consent log:',complianceStatus.error);
  }
}
const suppressionOf=target=>matchSuppression(target,SUPPRESSIONS);
export const suppressionForLead=l=>suppressionOf({email:l&&l.email,web:l&&l.web});
export const suppressionForAddress=a=>suppressionOf(a);
export const suppressionForContact=l=>suppressionOf({email:isEmail(normAddress(l&&l.contact))?l.contact:'',web:l&&l.link});
export const consentOfLead=l=>consentFor(l&&l.email,CONSENT);
const today=()=>new Date().toISOString().slice(0,10);
const leadName=id=>{const l=id&&leadById(id);return l?l.name:'';};
const day=iso=>String(iso||'').slice(0,10);

export async function addSuppressions({addresses,reason,source,note,leadId}){
  const added=[];
  for(const a of addresses){
    if(suppressionOf(a)&&suppressionOf(a).address===a)continue; // already active
    const {data,error}=await sb.from('suppressions').insert({address:a,reason,source:source||'',note:note||'',lead_id:leadId||null}).select().single();
    if(error){dbError('Could not add '+a+' to the suppression list — '+error.message);continue;}
    SUPPRESSIONS.push(dbSuppressionToClient(data)); added.push(a);
    const l=leadId?leadById(leadId):LEADS.find(x=>x.email&&normAddress(x.email)===a);
    if(l)addHistory(l.id,'note','Added to the suppression list ('+(REASONS[reason]||reason).toLowerCase()+')',{suppression:a});
  }
  return added;
}
export async function liftSuppression(id,note){
  const s=SUPPRESSIONS.find(x=>x.id===id); if(!s||s.liftedAt)return false;
  const at=new Date().toISOString();
  const {error}=await sb.from('suppressions').update({lifted_at:at,lifted_note:note||''}).eq('id',id);
  if(error){dbError('Could not lift that suppression — '+error.message);return false;}
  s.liftedAt=at; s.liftedNote=note||'';
  return true;
}
export async function recordConsent({leadId,address,basis,source,note,obtainedOn,expiresOn}){
  const a=normAddress(address);
  if(!isEmail(a)){dbError('Enter the recipient’s email address.');return null;}
  if(!BASES[basis]){dbError('Pick a consent basis.');return null;}
  if(!String(source||'').trim()){dbError('Say where the address or permission came from — that is what makes the record useful later.');return null;}
  const row={address:a,basis,source:String(source).trim(),note:note||'',lead_id:leadId||null,obtained_on:obtainedOn||today(),expires_on:expiresOn||null};
  const {data,error}=await sb.from('consent_records').insert(row).select().single();
  if(error){dbError('Could not save to the consent log — '+error.message);return null;}
  const rec=dbConsentToClient(data); CONSENT.push(rec);
  if(leadId)addHistory(leadId,'note','Consent recorded: '+BASES[basis].toLowerCase(),{consent:basis});
  return rec;
}

/* ---- the consent block in the lead drawer ---- */
export function consentSectionHtml(l){
  const sup=suppressionForLead(l), con=consentOfLead(l), lid=escAttr(l.id);
  const status=sup
    ? `<div class="supbox">${'⛔'} <b>Do not contact.</b> ${esc(sup.address)} is on your suppression list (${esc((REASONS[sup.reason]||sup.reason).toLowerCase())}, ${esc(day(sup.createdAt))}). LeadGrid won’t draft or open an email to this lead. <a data-action="goto-compliance" style="cursor:pointer">Manage the list</a></div>`
    : !l.email
      ? `<div class="enrichnote">This lead has no email address, so there is nothing to check or log. If you type an address in Gmail, the suppression list <b>cannot</b> check it.</div>`
      : con
        ? `<div class="consentbox ${con.expired?'warn':'ok'}">${con.expired?'⚠️ Lapsed':'✓'} <b>${esc(BASES[con.basis]||con.basis)}</b> — ${esc(con.source)} · obtained ${esc(con.obtainedOn)}${con.expiresOn?' · '+(con.expired?'expired':'expires')+' '+esc(con.expiresOn):''}${con.note?'<div style="color:var(--muted);margin-top:3px">'+esc(con.note)+'</div>':''}</div>`
        : `<div class="consentbox none">No consent basis is recorded for ${esc(l.email)}. Record one below, or be sure you have an exemption, before you send.</div>`;
  const form=complianceStatus.error?'':`<details class="consentform"><summary>${sup?'Consent log':'Record a consent basis / mark do-not-contact'}</summary>
      <div class="cfgrid">
        <label>Email address<input id="cs-addr" class="emsubj" value="${escAttr(l.email||'')}" placeholder="name@business.com"></label>
        <label>Basis<select id="cs-basis" class="emsubj">${Object.entries(BASES).map(([k,v])=>`<option value="${k}">${esc(v)}</option>`).join('')}</select></label>
        <label class="wide">Where it came from <span style="color:var(--dim)">(required)</span><input id="cs-source" class="emsubj" placeholder="e.g. address published on their contact page https://… · they emailed me 2026-11-02"></label>
        <label>Obtained<input id="cs-obtained" type="date" class="emsubj" value="${today()}"></label>
        <label>Expires <span style="color:var(--dim)">(optional)</span><input id="cs-expires" type="date" class="emsubj"></label>
        <label class="wide">Note <span style="color:var(--dim)">(optional)</span><input id="cs-note" class="emsubj"></label>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
        <button class="btn ghost" data-action="save-consent" data-id="${lid}">Save to consent log</button>
        <span style="flex:1"></span>
        <select id="cs-reason" class="emsubj" style="width:auto;margin:0">${Object.entries(REASONS).map(([k,v])=>`<option value="${k}"${k==='unsubscribed'?' selected':''}>${esc(v)}</option>`).join('')}</select>
        <button class="btn danger-ghost" data-action="suppress-lead" data-id="${lid}">⛔ Do not contact</button>
      </div>
      <div class="enrichnote">The log is append-only: a record can’t be edited or deleted, only added to. Suppressions are lifted, never erased.</div>
    </details>`;
  const err=complianceStatus.error?`<div class="compwarn">The consent log and suppression list couldn’t be loaded (${esc(complianceStatus.error)}). Has the consent/suppression migration been applied? Until it is, emails can’t be drafted.</div>`:'';
  return `<div class="st">Consent &amp; do-not-contact</div>${err}${status}${form}`;
}
export function refreshConsentSection(id){
  const l=leadById(id), el=$('#consent-sec'); if(l&&el)el.innerHTML=consentSectionHtml(l);
}

export async function saveConsentFromDrawer(id){
  const l=leadById(id); if(!l)return;
  const rec=await recordConsent({leadId:id,address:$('#cs-addr').value,basis:$('#cs-basis').value,source:$('#cs-source').value,
    note:$('#cs-note').value,obtainedOn:$('#cs-obtained').value,expiresOn:$('#cs-expires').value});
  if(rec)refreshConsentSection(id);
  return rec;
}
export async function suppressFromDrawer(id){
  const l=leadById(id); if(!l)return;
  const a=normAddress($('#cs-addr').value||l.email);
  if(!isEmail(a)){dbError('Enter the email address to suppress (or use the Compliance page to suppress a whole domain).');return;}
  const added=await addSuppressions({addresses:[a],reason:$('#cs-reason').value,source:'From the lead drawer',note:'',leadId:id});
  refreshConsentSection(id);
  return added;
}

/* ---- the Compliance view ---- */
const dl=(name,text)=>{const u=URL.createObjectURL(new Blob([text],{type:'text/csv'}));const a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),1000);};
export function downloadSuppressions(){
  dl('suppression-list.csv',toCsv(SUPPRESSIONS,[{label:'address',get:s=>s.address},{label:'reason',get:s=>s.reason},{label:'added',get:s=>s.createdAt},
    {label:'source',get:s=>s.source},{label:'note',get:s=>s.note},{label:'lifted_at',get:s=>s.liftedAt||''},{label:'lifted_note',get:s=>s.liftedNote}]));
}
export function downloadConsent(){
  dl('consent-log.csv',toCsv(CONSENT,[{label:'address',get:r=>r.address},{label:'basis',get:r=>r.basis},{label:'source',get:r=>r.source},{label:'obtained_on',get:r=>r.obtainedOn},
    {label:'expires_on',get:r=>r.expiresOn||''},{label:'note',get:r=>r.note},{label:'recorded_at',get:r=>r.createdAt},{label:'lead',get:r=>leadName(r.leadId)}]));
}
export async function addSuppressionsFromView(){
  const {addresses,invalid}=parseAddresses($('#cv-addrs').value);
  if(!addresses.length){dbError('Paste one or more email addresses (or @domain.com for a whole domain).');return;}
  const added=await addSuppressions({addresses,reason:$('#cv-reason').value,source:$('#cv-source').value.trim(),note:'',leadId:null});
  if(invalid.length)dbError('Skipped, not an email or @domain: '+invalid.slice(0,5).join(', '));
  if(added.length)$('#cv-addrs').value='';
  renderCompliance();
}
export function askLift(id){
  const s=SUPPRESSIONS.find(x=>x.id===id); if(!s)return;
  openConfirm(`Lift the suppression on <b>${esc(s.address)}</b>?<br><span style="color:var(--muted);font-size:12.5px">Only do this if the person has clearly asked to hear from you again; keep the evidence. The entry stays in the history. LeadGrid will be able to draft to this address again.</span><input id="lift-note" class="emsubj" style="margin-top:10px" placeholder="Why — e.g. they emailed on 2026-12-03 asking to be re-added">`,
    async()=>{const note=($('#lift-note')||{}).value||''; if(await liftSuppression(id,note))renderCompliance();});
}

export function renderCompliance(){
  const el=$('#v-compliance'); if(!el)return;
  const active=SUPPRESSIONS.filter(s=>!s.liftedAt).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  const lifted=SUPPRESSIONS.filter(s=>s.liftedAt).sort((a,b)=>new Date(b.liftedAt)-new Date(a.liftedAt));
  const log=[...CONSENT].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  const noConsent=LEADS.filter(l=>l.email&&!consentOfLead(l)&&!suppressionForLead(l));
  el.innerHTML=`<div class="viewhead"><div><div class="t">Compliance</div><div class="s">Your suppression list and consent log. LeadGrid never sends email: these stop it drafting to people who opted out and keep your record of why you contacted who you did.</div></div></div>
    ${complianceStatus.error?`<div class="compwarn" style="margin-bottom:16px">Couldn’t load the lists (${esc(complianceStatus.error)}). The consent/suppression migration probably hasn’t been applied to this database yet. Until it is, the server refuses to draft emails (it fails closed rather than risk emailing someone who opted out).</div>`:''}
    <div class="enrichnote" style="margin:0 0 16px"><span>You are responsible for complying with anti-spam law (for example CASL in Canada). This page records what you tell it; it does not check consent, receive unsubscribe requests, or verify anything. Read <b>docs/COMPLIANCE.md</b> for exactly what is and isn’t covered.</span></div>
    <div class="grid2">
      <div class="card"><h3>Suppression list <small style="color:var(--dim);font-weight:400">${active.length} active</small></h3>
        <div class="enrichnote" style="margin:0 0 10px"><span>When someone writes back to your unsubscribe address, a message bounces, or someone says “stop”, add them here. Use <b>@domain.com</b> to cover a whole company. LeadGrid won’t draft or open an email to a listed address, or to a lead whose website is on a listed domain.</span></div>
        <textarea id="cv-addrs" class="emsubj" rows="3" style="width:100%;resize:vertical" placeholder="one@example.com&#10;two@example.com, @wholecompany.com"></textarea>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          <select id="cv-reason" class="emsubj" style="width:auto;margin:0">${Object.entries(REASONS).map(([k,v])=>`<option value="${k}"${k==='unsubscribed'?' selected':''}>${esc(v)}</option>`).join('')}</select>
          <input id="cv-source" class="emsubj" style="flex:1;min-width:180px;margin:0" placeholder="Where the request came from (e.g. reply of 2026-12-01)">
          <button class="btn" data-action="add-suppressions">Add to list</button>
        </div>
        <div class="suplist">${active.length?active.map(s=>`<div class="suprow"><div style="min-width:0"><b class="mono">${esc(s.address)}</b>${isDomainEntry(s.address)?' <span class="pill-mini">whole domain</span>':''}<div style="color:var(--muted);font-size:12px">${esc(REASONS[s.reason]||s.reason)} · ${esc(day(s.createdAt))}${s.source?' · '+esc(s.source):''}${s.leadId&&leadName(s.leadId)?' · '+esc(leadName(s.leadId)):''}</div></div><button class="btn ghost" data-action="lift-suppression" data-id="${escAttr(s.id)}">Lift…</button></div>`).join(''):'<div style="color:var(--dim);font-size:13px;margin-top:12px">Nobody is suppressed yet.</div>'}</div>
        ${lifted.length?`<details style="margin-top:12px"><summary style="cursor:pointer;color:var(--muted);font-size:12.5px">${lifted.length} lifted (history)</summary>${lifted.map(s=>`<div class="suprow lifted"><div style="min-width:0"><span class="mono">${esc(s.address)}</span><div style="color:var(--muted);font-size:12px">${esc(REASONS[s.reason]||s.reason)} ${esc(day(s.createdAt))} → lifted ${esc(day(s.liftedAt))}${s.liftedNote?' · '+esc(s.liftedNote):''}</div></div></div>`).join('')}</details>`:''}
        <div style="margin-top:12px"><button class="btn ghost" data-action="download-suppressions"${SUPPRESSIONS.length?'':' disabled'}>Download CSV</button></div>
      </div>
      <div class="card"><h3>Consent log <small style="color:var(--dim);font-weight:400">${log.length} record${log.length===1?'':'s'}</small></h3>
        <div class="enrichnote" style="margin:0 0 10px">Append-only. Add records from a lead’s drawer (“Consent &amp; do-not-contact”). Each says which basis you rely on, where the address or permission came from, and when.</div>
        ${noConsent.length?`<div class="compwarn" style="margin:0 0 10px">${noConsent.length} lead${noConsent.length===1?' has':'s have'} an email address but no consent basis recorded.</div>`:''}
        <div class="suplist">${log.length?log.slice(0,60).map(r=>`<div class="suprow"><div style="min-width:0"><b class="mono">${esc(r.address)}</b><div style="color:var(--muted);font-size:12px">${esc(BASES[r.basis]||r.basis)} · obtained ${esc(r.obtainedOn)}${r.expiresOn?' · expires '+esc(r.expiresOn):''}</div><div style="color:var(--dim);font-size:12px">${esc(r.source)}${leadName(r.leadId)?' · '+esc(leadName(r.leadId)):''} · logged ${esc(timeAgo(new Date(r.createdAt)))}</div></div></div>`).join(''):'<div style="color:var(--dim);font-size:13px">Nothing recorded yet.</div>'}</div>
        ${log.length>60?`<div class="enrichnote">Showing the newest 60 — download the CSV for all ${log.length}.</div>`:''}
        <div style="margin-top:12px"><button class="btn ghost" data-action="download-consent"${log.length?'':' disabled'}>Download CSV</button></div>
      </div>
    </div>`;
}

delegate($('#v-compliance'),{
  'add-suppressions':()=>addSuppressionsFromView(),
  'lift-suppression':({id})=>askLift(id),
  'download-suppressions':()=>downloadSuppressions(),
  'download-consent':()=>downloadConsent(),
});
