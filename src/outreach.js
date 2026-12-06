// Outreach layer. "Why reach out" is built only from stored lead data; the review summary and the
// outreach email come from Claude via /api/summarize-reviews and /api/generate-email (keys stay
// server-side — see server/summarizeReviews.js, server/generateEmail.js). Drafts land in editable
// fields; nothing sends automatically.
import {$,leadById,esc,escAttr,hash} from './helpers.js';
import {stageOf,SETTINGS} from './state.js';
import {sb,apiFetch,dbError} from './sb.js';
import {addHistory} from './history.js';
import {ic} from './icons.js';
import {hunterSender,COMPLIANCE_NOTE} from './hunter.js';
import {suppressionForLead,consentOfLead} from './compliance.js';
import {REASONS} from './suppress.js';

let curLead=null, emailVariant=0;
export const setCurLead=v=>{curLead=v;};

// "Why reach out": a plain statement of what is actually recorded on this lead — nothing inferred,
// nothing about what the business is "losing", and no wording variants dressed up as AI. Every
// sentence is built from a stored field; when a field is missing the sentence is simply absent.
export function whyReachOut(l){
  const out=[];
  const where=[l.cat,l.city].filter(Boolean).join(', ');
  const rated=+l.rating>0&&+l.reviewCount>0;
  out.push(`${l.name}${where?' ('+where+')':''}${rated?` has ${l.rating}★ from ${l.reviewCount} Google review${+l.reviewCount===1?'':'s'}`:' has no Google rating yet'}.`);
  const revs=(l.reviews||[]).filter(r=>r&&String(r.text||'').trim());
  const comp=revs.filter(r=>r.complaint);
  if(comp.length){
    const themes=[...new Set(comp.map(r=>r.theme).filter(Boolean))].map(t=>'“'+t+'”');
    out.push(`${comp.length} of the ${revs.length} saved review${revs.length===1?'':'s'} match${comp.length===1?'es':''} a no-reply / can’t-book phrase (${themes.join(', ')}) — keyword match, read them below.`);
  }
  if(!l.website)out.push('No website is linked on their Google profile.');
  else{
    const a=l.siteAudit;
    if(a&&!a.error)out.push(a.issues&&a.issues.length?`Site check found: ${a.issues.join(', ')}.`:'Site check found no issues.');
    else out.push('Has a website (not checked yet).');
  }
  out.push(`Sales score ${l.score}${l.hot?', flagged hot':''}.`);
  out.push(l.stage==='new'?'No outreach logged yet.':`Currently at the ${stageOf(l.stage).name.toLowerCase()} stage.`);
  return out.join(' ');
}

export function aiScaffold(){return `
  <div class="dsec"><div class="st">Why reach out</div>
    <div id="ai-why" class="aitext"></div>
    <div class="enrichnote">From the data saved on this lead — nothing is inferred.</div></div>
  <div class="dsec"><div class="st">What their reviews say <span class="aibadge">${ic('spark','#fff',10)} Claude</span></div>
    <div id="ai-review"></div></div>
  <div class="dsec"><div class="aihead"><div class="st">Outreach email <span class="aibadge">${ic('spark','#fff',10)} Claude</span></div><button class="ai-regen" data-action="regen-email">${ic('spark','#4D9FFF',13)} Regenerate</button></div>
    <div id="ai-email"></div></div>`;
}
const stars=n=>Math.max(0,Math.min(5,Math.round(+n||0)));
/* ---- What their reviews say: Claude's summary of the REAL reviews saved on the lead ---- */
const MIN_REVIEWS=3; // keep in step with server/summarizeReviews.js
const usableReviews=l=>(l.reviews||[]).filter(r=>r&&String(r.text||'').trim().length>=10);
// Fingerprint of the review text: the cached summary is reused only while the reviews are unchanged.
const reviewSig=l=>String(hash(usableReviews(l).map(r=>(r.rating||0)+':'+r.text).join('\n')));

function sentimentChip(t){
  const cls=t.sentiment==='positive'?'pro':t.sentiment==='negative'?'con':'mix';
  const sign=t.sentiment==='positive'?'+':t.sentiment==='negative'?'−':'±';
  return `<div class="thememe"><span class="tchip ${cls}">${sign} ${esc(t.text)}</span><q>${esc(t.supportingQuote)}</q></div>`;
}
// Google shows at most 5 reviews per place, and older leads only kept the complaint reviews —
// say so rather than letting the panel imply it read everything.
function coverageNote(l,n){
  const all=usableReviews(l), partial=all.some(r=>!r.full);
  return `Based on ${n} review${n===1?'':'s'} saved for this lead (Google returns at most 5 of ${esc(l.reviewCount)})`+
    (partial?' — this lead was saved before full reviews were kept, so these are only the complaint reviews and the picture is skewed to the negative':'')+'.';
}
function recentReviews(l){
  const revs=usableReviews(l).slice(0,3);
  return revs.length?`<div class="revlist"><div class="revlist-h">Recent reviews <span>${esc(l.reviewCount)} total</span></div>${revs.map(rw=>`<div class="revcard"><div class="revtop"><b>${esc(rw.author)}</b><span class="revstars">${'★'.repeat(stars(rw.rating))}${'☆'.repeat(5-stars(rw.rating))}</span><time>${esc(rw.time)}</time></div><p>${esc(rw.text)}</p></div>`).join('')}</div>`:'';
}
function reviewPanel(l,state,detail){
  let main;
  if(state==='loading')main=skel(3)+`<div class="enrichnote">${ic('spark','#5C6E8A',12)} Claude is reading the reviews…</div>`;
  else if(state==='error')main=`<div class="enrichnote"><span style="color:#F87171">${ic('x','#F87171',12)} Couldn’t summarise the reviews — ${esc(detail)}</span> · <a data-action="refresh-reviews" style="cursor:pointer">Retry</a></div>`;
  else if(state==='few')main=`<div class="aitext" style="color:var(--muted)">Not enough reviews to summarise.</div><div class="enrichnote">${esc(usableReviews(l).length)} usable review${usableReviews(l).length===1?'':'s'} saved for this lead; at least ${MIN_REVIEWS} are needed. Nothing is guessed.</div>`;
  else if(state==='none')main=`<div class="aitext" style="color:var(--muted)">Not enough reviews to summarise.</div><div class="enrichnote">The saved reviews don’t support any specific theme, so none is shown. <a data-action="refresh-reviews" style="cursor:pointer">Re-check</a></div>`;
  else{
    const s=detail;
    main=(s.summary?`<div class="aitext">${esc(s.summary)}</div>`:'')+
      `<div class="themelist">${s.themes.map(sentimentChip).join('')}</div>`+
      `<div class="enrichnote">${ic('spark','#22C55E',12)} ${coverageNote(l,s.reviewsUsed)} Quotes are verbatim. <a data-action="refresh-reviews" style="cursor:pointer">Re-summarise</a></div>`;
  }
  return main+recentReviews(l);
}
let reviewReq=0;
async function loadReviewSummary(l,force){
  const box=()=>($('#ai-review')&&curLead===l.id)?$('#ai-review'):null;
  const paint=(st,d)=>{const b=box();if(b)b.innerHTML=reviewPanel(l,st,d);};
  if(usableReviews(l).length<MIN_REVIEWS){paint('few');return;}
  const sig=reviewSig(l), c=l.reviewSummary;
  if(!force&&c&&c.sig===sig){paint(c.themes&&c.themes.length?'ok':'none',c);return;}
  const mine=++reviewReq;
  paint('loading');
  try{
    const res=await apiFetch('/api/summarize-reviews',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({leadId:l.id,name:l.name,cat:l.cat,reviews:usableReviews(l).map(r=>({rating:r.rating,text:r.text}))})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
    l.reviewSummary={themes:data.themes||[],summary:data.summary||'',reviewsUsed:data.reviewsUsed||0,model:data.model||null,sig,at:new Date().toISOString()};
    sb.from('leads').update({review_summary:l.reviewSummary}).eq('id',l.id)
      .then(({error})=>{if(error)dbError('Failed to save review summary — '+error.message);});
    if(mine===reviewReq)paint(l.reviewSummary.themes.length?'ok':'none',l.reviewSummary);
  }catch(err){
    if(mine===reviewReq)paint('error',err.message);
  }
}
export function refreshReviewSummary(){const l=leadById(curLead);if(l)loadReviewSummary(l,true);}
function skel(n){return '<div class="ai-skel">'+Array.from({length:n}).map(()=>'<span></span>').join('')+'</div>';}

export function renderAI(l){
  const why=$('#ai-why'); if(why)why.textContent=whyReachOut(l);
  loadReviewSummary(l,false);
  emailVariant=0;
  loadEmail(l);
}

/* ---- Claude-drafted outreach email ---- */
const ANGLE_LABEL={unanswered:'unanswered complaints',no_website:'no website',weak_site:'weak site',few_reviews:'few reviews',low_rating:'low rating',odd_status:'listing status'};
function leadPayload(l){
  return {name:l.name,cat:l.cat,city:l.city,province:l.province,rating:l.rating,
    reviewCount:l.reviewCount,website:!!l.website,web:l.web,gaps:l.gaps||[],gapSummary:l.gapSummary||'',
    siteAuditIssues:(l.siteAudit&&l.siteAudit.issues)||[],
    complaints:(l.reviews||[]).filter(r=>r&&r.complaint).slice(0,3).map(r=>r.text)};
}
async function loadEmail(l){
  const box=$('#ai-email'); if(!box)return;
  const sup=suppressionForLead(l);
  if(sup){ // never draft to someone on the suppression list (the server refuses too)
    box.innerHTML=`<div class="supbox">⛔ <b>Not drafted.</b> ${esc(sup.address)} is on your suppression list (${esc((REASONS[sup.reason]||sup.reason).toLowerCase())}). LeadGrid won’t draft or open an email to this lead. Lift the entry on the Compliance page if that is wrong.</div>`;
    return;
  }
  box.innerHTML=`<div class="emailbox">${skel(6)}<div class="enrichnote" style="margin-top:8px">${ic('spark','#5C6E8A',12)} Claude is drafting a personalised email…</div></div>`;
  try{
    const res=await apiFetch('/api/generate-email',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({lead:leadPayload(l),to:l.email||'',variant:emailVariant,sender:hunterSender(),gapWeights:SETTINGS.gapWeights.weights})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
    renderEmailBox(l,data.subject,data.body,data.angle,data.model,null);
  }catch(err){
    renderEmailBox(l,`Quick idea for ${l.name}`,'',null,null,err.message);
  }
}
function renderEmailBox(l,subject,body,angle,model,error){
  const box=$('#ai-email'); if(!box)return;
  const note=error
    ? `<span style="color:#F87171">${ic('x','#F87171',12)} ${esc(error)}</span> · <a data-action="regen-email" style="cursor:pointer">Retry</a>`
    : `${ic('spark','#22C55E',12)} Claude${model?' ('+esc(model)+')':''}${angle&&ANGLE_LABEL[angle]?' · angle: '+ANGLE_LABEL[angle]:''} · edit before sending`;
  box.innerHTML=`
    <div class="emailbox">
      <div class="emrow"><span class="emlbl">To</span><span class="emto">${l.email?esc(l.email):'<span style="color:var(--dim)">no email yet — add it in Gmail</span>'}</span></div>
      <input id="ai-subj" class="emsubj" value="${escAttr(subject)}">
      <textarea id="ai-body" class="embody" rows="17" data-on-input="check-footer">${esc(body)}</textarea>
      <div class="emacts">
        <button class="btn" data-action="send-gmail">${ic('mail','#fff',15)} Open in Gmail</button>
        <button class="btn ghost" data-action="send-default">${ic('mail')} Default mail</button>
        <button class="btn ghost" id="copybtn" data-action="copy-email">Copy</button>
      </div>
      ${recipientNotes(l)}
      <div class="compwarn" id="ai-compwarn" style="display:none"></div>
      <div class="compnote">${esc(COMPLIANCE_NOTE)}</div>
      <div class="enrichnote" style="margin-top:2px">${note}</div>
    </div>`;
}

export function regenEmail(){ emailVariant++; loadEmail(leadById(curLead)); }

function emailFields(){const l=leadById(curLead);return {to:l.email||'',su:($('#ai-subj')||{}).value||'',body:($('#ai-body')||{}).value||''};}
// The generated footer (name, address, unsubscribe line) is editable text. If it has been deleted or changed
// so the saved address / unsubscribe contact no longer appears, say so right above the send buttons.
// This warns; it does not block, and it cannot tell whether the message is otherwise compliant.
// What the app can and can't vouch for about THIS recipient, shown above the send buttons.
function recipientNotes(l){
  const notes=[];
  if(!l.email)notes.push('This lead has no email address. If you type one in Gmail, the suppression list can’t check it.');
  else{
    const c=consentOfLead(l);
    if(!c)notes.push(`No consent basis is recorded for ${esc(l.email)} — record one in “Consent &amp; do-not-contact” above, or be sure you have an exemption.`);
    else if(c.expired)notes.push(`The recorded consent basis for ${esc(l.email)} lapsed on ${esc(c.expiresOn)}.`);
  }
  return notes.map(n=>`<div class="compwarn">${n}</div>`).join('');
}
// Re-checked at the moment of sending: the list may have changed since the drawer opened.
function stillAllowed(){
  const l=leadById(curLead), sup=l&&suppressionForLead(l);
  if(!sup)return true;
  dbError(sup.address+' is on your suppression list — not opening an email.');
  loadEmail(l);
  return false;
}
function footerCheck(body){
  const s=hunterSender(), missing=[];
  if(!s.address||!body.includes(s.address))missing.push('your mailing address');
  if(!s.unsubscribe||!body.includes(s.unsubscribe))missing.push('the unsubscribe line');
  const w=$('#ai-compwarn'); if(!w)return;
  w.style.display=missing.length?'block':'none';
  w.textContent=missing.length?'This message no longer contains '+missing.join(' or ')+'. Anti-spam rules such as CASL generally require sender identification and an unsubscribe mechanism — put it back before sending.':'';
}
export function checkEmailFooter(){footerCheck(($('#ai-body')||{}).value||'');}
function logOutreach(how){footerCheck(($('#ai-body')||{}).value||'');const su=($('#ai-subj')||{}).value||'';if(curLead){const c=consentOfLead(leadById(curLead));addHistory(curLead,'email_drafted',how+(su?' — “'+su+'”':''),{consent:c?c.basis:null});}}
export function sendGmail(){if(!stillAllowed())return;const{to,su,body}=emailFields();logOutreach('Opened outreach in Gmail');window.open('https://mail.google.com/mail/?view=cm&fs=1&to='+encodeURIComponent(to)+'&su='+encodeURIComponent(su)+'&body='+encodeURIComponent(body),'_blank');}
export function sendDefault(){if(!stillAllowed())return;const{to,su,body}=emailFields();logOutreach('Opened outreach in mail app');window.location.href='mailto:'+encodeURIComponent(to)+'?subject='+encodeURIComponent(su)+'&body='+encodeURIComponent(body);}
export function copyEmail(){if(!stillAllowed())return;const{su,body}=emailFields();const txt=su+'\n\n'+body;(navigator.clipboard?navigator.clipboard.writeText(txt):Promise.reject()).then(()=>{const b=$('#copybtn');if(b){b.textContent='Copied ✓';setTimeout(()=>b.textContent='Copy',1400);}logOutreach('Copied outreach email');}).catch(()=>{const t=$('#ai-body');if(t){t.focus();t.select();document.execCommand&&document.execCommand('copy');}});}
