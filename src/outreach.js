// AI outreach layer. The "Why reach out" blurb is still a local template; the review summary and the
// outreach email come from Claude via /api/summarize-reviews and /api/generate-email (keys stay
// server-side — see server/summarizeReviews.js, server/generateEmail.js). Drafts land in editable
// fields; nothing sends automatically.
import {$,leadById,esc,escAttr,hash} from './helpers.js';
import {stageOf} from './state.js';
import {sb,apiFetch,dbError} from './sb.js';
import {addHistory} from './history.js';
import {ic} from './icons.js';
import {hunterSender} from './hunter.js';

let curLead=null, aiSeed=0, emailVariant=0;
export const setCurLead=v=>{curLead=v;};
export const setAiSeed=v=>{aiSeed=v;};
export {aiSeed};

function ratingWord(r){return r>=4.6?'highly-rated':r>=4.2?'well-reviewed':r>=3.8?'solidly-rated':'up-and-coming';}
function priorityWord(s){return s>=75?'top-priority':s>=58?'a strong':s>=45?'a moderate':'a lower-priority';}
function genWhy(l,seed){
  const cat=l.cat.toLowerCase();
  const open=seed%2
    ? `${l.name} is ${ratingWord(l.rating)==='up-and-coming'?'an':'a'} ${ratingWord(l.rating)} ${cat} in ${l.city} — ${l.rating}★ across ${l.reviewCount} Google reviews.`
    : `With ${l.reviewCount} reviews at ${l.rating}★, ${l.name} is one of the more established ${cat}s in ${l.city}.`;
  const un=(l.gaps||[]).find(g=>g.type==='unanswered');
  const nComp=(l.reviews||[]).filter(r=>r&&r.complaint).length;
  const gap=un
    ? `${nComp} of the Google reviews we can see say customers got no reply, nobody answered, or they couldn't book. With ${l.reviewCount} reviews they clearly have demand — enquiries they already attract are slipping away, which fast replies and easy online booking would win back.`
    : l.website
    ? `They already have a website, but there are quick wins in turning Google traffic into booked customers — follow-up automation and review generation especially.`
    : `Critically, they have no website. Customers finding them on Google have no way to book or learn more, so they're leaking business to competitors who show up polished — exactly the gap you close.`;
  const fit=`At a sales score of ${l.score}, this is ${priorityWord(l.score)} target${l.hot?', and it’s already flagged hot':''}.`;
  const now=l.stage==='new'?'No one has reached out yet, so you’d be first in the door.':`They’re currently at the ${stageOf(l.stage).name.toLowerCase()} stage — keep the momentum going.`;
  return `${open} ${gap} ${fit} ${now}`;
}
export function genAI(l,seed){return {why:genWhy(l,seed)};}

export function aiScaffold(){return `
  <div class="dsec"><div class="aihead"><div class="st">Why reach out <span class="aibadge">${ic('spark','#fff',10)} AI</span></div><button class="ai-regen" onclick="regenAI()">${ic('spark','#4D9FFF',13)} Regenerate</button></div>
    <div id="ai-why" class="aitext"></div></div>
  <div class="dsec"><div class="st">What their reviews say <span class="aibadge">${ic('spark','#fff',10)} Claude</span></div>
    <div id="ai-review"></div></div>
  <div class="dsec"><div class="aihead"><div class="st">Outreach email <span class="aibadge">${ic('spark','#fff',10)} Claude</span></div><button class="ai-regen" onclick="regenEmail()">${ic('spark','#4D9FFF',13)} Regenerate</button></div>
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
  else if(state==='error')main=`<div class="enrichnote"><span style="color:#F87171">${ic('x','#F87171',12)} Couldn’t summarise the reviews — ${esc(detail)}</span> · <a onclick="refreshReviewSummary()">Retry</a></div>`;
  else if(state==='few')main=`<div class="aitext" style="color:var(--muted)">Not enough reviews to summarise.</div><div class="enrichnote">${esc(usableReviews(l).length)} usable review${usableReviews(l).length===1?'':'s'} saved for this lead; at least ${MIN_REVIEWS} are needed. Nothing is guessed.</div>`;
  else if(state==='none')main=`<div class="aitext" style="color:var(--muted)">Not enough reviews to summarise.</div><div class="enrichnote">The saved reviews don’t support any specific theme, so none is shown. <a onclick="refreshReviewSummary()">Re-check</a></div>`;
  else{
    const s=detail;
    main=(s.summary?`<div class="aitext">${esc(s.summary)}</div>`:'')+
      `<div class="themelist">${s.themes.map(sentimentChip).join('')}</div>`+
      `<div class="enrichnote">${ic('spark','#22C55E',12)} ${coverageNote(l,s.reviewsUsed)} Quotes are verbatim. <a onclick="refreshReviewSummary()">Re-summarise</a></div>`;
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

export function renderAI(l,seed){
  const a=genAI(l,seed);
  const why=$('#ai-why'); if(why)why.textContent=a.why;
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
  box.innerHTML=`<div class="emailbox">${skel(6)}<div class="enrichnote" style="margin-top:8px">${ic('spark','#5C6E8A',12)} Claude is drafting a personalised email…</div></div>`;
  try{
    const res=await apiFetch('/api/generate-email',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({lead:leadPayload(l),variant:emailVariant,sender:hunterSender()})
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
    ? `<span style="color:#F87171">${ic('x','#F87171',12)} ${esc(error)}</span> · <a onclick="regenEmail()" style="cursor:pointer">Retry</a>`
    : `${ic('spark','#22C55E',12)} Claude${model?' ('+esc(model)+')':''}${angle&&ANGLE_LABEL[angle]?' · angle: '+ANGLE_LABEL[angle]:''} · edit before sending`;
  box.innerHTML=`
    <div class="emailbox">
      <div class="emrow"><span class="emlbl">To</span><span class="emto">${l.email?esc(l.email):'<span style="color:var(--dim)">no email yet — add it in Gmail</span>'}</span></div>
      <input id="ai-subj" class="emsubj" value="${escAttr(subject)}">
      <textarea id="ai-body" class="embody" rows="12">${esc(body)}</textarea>
      <div class="emacts">
        <button class="btn" onclick="sendGmail()">${ic('mail','#fff',15)} Open in Gmail</button>
        <button class="btn ghost" onclick="sendDefault()">${ic('mail')} Default mail</button>
        <button class="btn ghost" id="copybtn" onclick="copyEmail()">Copy</button>
      </div>
      <div class="enrichnote" style="margin-top:2px">${note}</div>
    </div>`;
}

export function regenAI(){
  const el=$('#ai-why'); if(el)el.innerHTML=skel(3);
  const l=leadById(curLead); aiSeed=(aiSeed+1)%2;
  setTimeout(()=>{const why=$('#ai-why'); if(why)why.textContent=genAI(l,aiSeed).why;},500);
}
export function regenEmail(){ emailVariant++; loadEmail(leadById(curLead)); }

function emailFields(){const l=leadById(curLead);return {to:l.email||'',su:($('#ai-subj')||{}).value||'',body:($('#ai-body')||{}).value||''};}
function logOutreach(how){const su=($('#ai-subj')||{}).value||'';if(curLead)addHistory(curLead,'email_drafted',how+(su?' — “'+su+'”':''),{});}
export function sendGmail(){const{to,su,body}=emailFields();logOutreach('Opened outreach in Gmail');window.open('https://mail.google.com/mail/?view=cm&fs=1&to='+encodeURIComponent(to)+'&su='+encodeURIComponent(su)+'&body='+encodeURIComponent(body),'_blank');}
export function sendDefault(){const{to,su,body}=emailFields();logOutreach('Opened outreach in mail app');window.location.href='mailto:'+encodeURIComponent(to)+'?subject='+encodeURIComponent(su)+'&body='+encodeURIComponent(body);}
export function copyEmail(){const{su,body}=emailFields();const txt=su+'\n\n'+body;(navigator.clipboard?navigator.clipboard.writeText(txt):Promise.reject()).then(()=>{const b=$('#copybtn');if(b){b.textContent='Copied ✓';setTimeout(()=>b.textContent='Copy',1400);}logOutreach('Copied outreach email');}).catch(()=>{const t=$('#ai-body');if(t){t.focus();t.select();document.execCommand&&document.execCommand('copy');}});}
