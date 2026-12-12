// Client Hunter view: a team of 12 Claudes finds the next paying client. The browser drives the
// pipeline one stage per request to /api/hunt (see server/hunter.js for what each stage does):
//   8 scouts search the live web -> the Teardown opens every proof link and removes weak leads ->
//   3 judges score survivors -> all 12 vote alone -> all 12 final-check -> drafts for the top 3.
// Nothing is ever sent: results are drafts the user copies. Winners can be added to the CRM.
import {$,esc,escAttr,safeHref,hash,scorePill,opportunityLine} from './helpers.js';
import {ic} from './icons.js';
import {LEADS,addedProspects} from './state.js';
import {sb,apiFetch,dbError} from './sb.js';
import {pickRepForNewLead,alreadyInCRM,saveNewLead} from './data.js';
import {updateBadges} from './router.js';
import {usd} from './usage.js';
import {delegate} from './actions.js';
import {DEMO} from './demo/flag.js';
import {suppressionForContact} from './compliance.js';
import {REASONS} from './suppress.js';
import {startOnboarding} from './onboarding.js';

/* ---- brief (saved in Supabase, editable per hunt) ---- */
// Phase 5 — Universal ICP: the brief is also the ICP. offer/idealClient/area have always been the
// minimum targeting info a hunt needs (requireBrief on the server); everything below is optional
// and widens that into the full ICP model (customer type, target industries/size, problems to look
// for, buying signals, exclusions, minimum evidence, free-text custom instructions) — one jsonb
// blob, one owner-scoped row, read by both the Hunter pipeline (server/hunter.js's briefText())
// and the Finder (icp()/icpExclusions() below), so there is nothing new to migrate or duplicate.
const DEFAULT_BRIEF={
  offer:'Booking-ready websites plus review and follow-up automation for local businesses',
  price:'',
  idealClient:'Local businesses of any type that rely on phone calls and bookings',
  area:'Toronto, ON',
  proof:'',
  customerType:'',industries:[],targetSize:'',problems:'',signals:'',exclusions:[],minEvidence:'',customInstructions:'',
  // Phase 5.1: distinguishes a brief that merely has the long-standing required fields (true for
  // every pre-Phase-5 account, since those fields already existed) from one actually reviewed
  // through the guided wizard. Never gates hasICP() — only whether the Dashboard's dismissible
  // "review with guided setup" prompt shows. icpPromptDismissedAt makes that dismissal sticky.
  icpReviewed:false,icpPromptDismissedAt:null,
  senderName:'',senderCompany:'',senderSite:'',senderCity:'', // your sign-off — saved with the brief (no built-in default)
  senderAddress:'',unsubscribe:'', // mailing address + unsubscribe email/link: appended to every generated message (server/compliance.js)
};
const H={brief:{...DEFAULT_BRIEF},run:null,history:[],historyLoaded:false,mode:'standard'};

/* ---- research mode: speed/cost/depth knob for the Hunter pipeline (server/researchModes.js) ---- */
const RESEARCH_MODES=[
  {id:'quick',label:'Quick',blurb:'Cheaper and faster: the same evidence checks, but a leaner model tier and no extra scout rounds.'},
  {id:'standard',label:'Standard',blurb:'The default balance of depth, speed and cost — unchanged from before research modes existed.'},
  {id:'deep',label:'Deep',blurb:'Stronger reasoning on every stage for tougher calls — slower and costs more.'},
];
// Extra scout rounds allowed when too few leads survive the Teardown — mirrors server/researchModes.js.
const EXTRA_ROUNDS={quick:0,standard:2,deep:2};

// Defensive parsing of the ICP list fields, same reasoning as src/settings.js's parseSearchTypes/
// parseAreas: whatever is stored (an old brief with no ICP fields at all, or something malformed)
// comes back as a clean, bounded array rather than failing.
const MAX_LIST=20,MAX_ITEM_LEN=80;
function parseList(v){
  return (Array.isArray(v)?v:[]).filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim().slice(0,MAX_ITEM_LEN)).slice(0,MAX_LIST);
}
function sanitizeBrief(b){
  return {...b,industries:parseList(b.industries),exclusions:parseList(b.exclusions)};
}

export async function loadHunterBrief(){
  try{
    const {data,error}=await sb.from('hunter_settings').select('brief').eq('id','default').maybeSingle();
    if(error)throw error;
    if(data&&data.brief)H.brief=sanitizeBrief({...DEFAULT_BRIEF,...data.brief});
  }catch(err){
    // Table not created yet (migration not applied) — the hunter still works with the defaults.
    console.warn('[hunter] could not load saved brief:',err.message);
  }
}
// Who outreach emails are from — comes from the saved brief (see server/generateEmail.js).
export const hunterSender=()=>({name:H.brief.senderName,company:H.brief.senderCompany,site:H.brief.senderSite,city:H.brief.senderCity,address:H.brief.senderAddress,unsubscribe:H.brief.unsubscribe});

/* ---- Universal ICP: read-only access for other views (Finder, Dashboard, onboarding) ---- */
export const icp=()=>H.brief; // the brief IS the ICP — see the header comment on DEFAULT_BRIEF
// The practical minimum to run a hunt (requireBrief on the server) doubles as "has this user set
// up an ICP at all" — an existing saved brief (pre-Phase-5) already satisfies it, so nobody is
// re-prompted to onboard just because new, optional fields were added.
export const hasICP=()=>!!(H.brief.offer&&H.brief.offer.trim()&&H.brief.idealClient&&H.brief.idealClient.trim()&&H.brief.area&&H.brief.area.trim());
export const icpExclusions=()=>H.brief.exclusions||[];
// Plain text, not HTML — callers must esc() this before putting it in innerHTML, same as every
// other DB-derived string in this app.
export function icpSummary(){
  const b=H.brief;
  if(!hasICP())return 'No targeting set up yet.';
  const parts=[b.customerType,b.offer,b.idealClient?'for '+b.idealClient:'','in '+b.area];
  let s=parts.filter(Boolean).join(' · ');
  if(b.industries&&b.industries.length)s+=' · '+b.industries.length+' target industr'+(b.industries.length===1?'y':'ies');
  if(b.exclusions&&b.exclusions.length)s+=' · '+b.exclusions.length+' exclusion'+(b.exclusions.length===1?'':'s');
  return s;
}
export function applyICP(fields){ H.brief=sanitizeBrief({...H.brief,...fields}); }

const FIELDS={offer:'hb-offer',price:'hb-price',idealClient:'hb-ideal',area:'hb-area',proof:'hb-proof',
  customerType:'hb-customertype',targetSize:'hb-size',problems:'hb-problems',signals:'hb-signals',minEvidence:'hb-minevidence',customInstructions:'hb-custom',
  senderName:'hb-name',senderCompany:'hb-company',senderSite:'hb-site',senderCity:'hb-city',senderAddress:'hb-address',unsubscribe:'hb-unsub'};
const LIST_FIELDS={industries:'hb-industries',exclusions:'hb-exclusions'}; // one item per line, like Settings' area textarea
function readBrief(){
  const b={...H.brief};
  Object.entries(FIELDS).forEach(([k,id])=>{const el=document.getElementById(id);if(el)b[k]=el.value.trim();});
  Object.entries(LIST_FIELDS).forEach(([k,id])=>{const el=document.getElementById(id);if(el)b[k]=parseList(el.value.split('\n'));});
  return b;
}
async function persistBrief(brief){
  const {error}=await sb.from('hunter_settings').upsert({id:'default',brief,updated_at:new Date().toISOString()});
  if(error)dbError('Could not save the brief — '+error.message+' (has the client_hunter migration been applied?)');
  return !error;
}
// For the onboarding wizard (src/onboarding.js), which has its own form fields and should not read
// the Hunter view's DOM — updates H.brief in memory and persists it the same way saveHunterBrief does.
export async function saveICP(fields){ applyICP(fields); return persistBrief(H.brief); }

// A legacy brief (hasICP() true purely from pre-existing offer/idealClient/area) vs. one actually
// reviewed through the guided wizard — see the DEFAULT_BRIEF comment above. Drives the Dashboard's
// dismissible "review with guided setup" prompt; never affects hasICP() or any Hunter/Finder behavior.
export const icpReviewed=()=>!!H.brief.icpReviewed;
export const icpPromptDismissed=()=>!!H.brief.icpPromptDismissedAt;
export async function dismissICPPrompt(){ applyICP({icpPromptDismissedAt:new Date().toISOString()}); return persistBrief(H.brief); }
export async function saveHunterBrief(){
  const brief=sanitizeBrief(readBrief()); H.brief=brief;
  const ok=await persistBrief(brief);
  if(ok){const b=$('#hb-saved');if(b){b.textContent='Saved ✓';setTimeout(()=>{if(b)b.textContent='';},2500);}}
}

/* ---- team ---- */
const SCOUTS=[
  {id:1,name:'New openings'},{id:2,name:'Asking for help'},{id:3,name:'Bad reviews'},{id:4,name:'Old websites'},
  {id:5,name:'Freelance jobs'},{id:6,name:'Hiring now'},{id:7,name:'Growing fast'},{id:8,name:'No replies'}];
const JUDGES=[{id:'budget',name:'Budget'},{id:'fit',name:'Fit'},{id:'timing',name:'Timing'}];
const VOTERS=[
  ...SCOUTS.map(s=>({id:'scout'+s.id,label:`Scout ${s.id} (${s.name})`,scoutId:s.id})),
  {id:'teardown',label:'the Teardown critic'},
  ...JUDGES.map(j=>({id:'judge-'+j.id,label:`the ${j.name} judge`})),
];
const REMOVAL_LABEL={
  not_real:"the business wasn't real, was closed, or the link was dead",
  proof_mismatch:"the proof didn't show what the scout claimed",
  stale:'the signal was more than 60 days old',
  chain:"it was a large chain that won't hire someone like you",
  already_served:'someone is already doing this job well for them',
  duplicate:'it duplicated another lead',
  cant_afford:"it clearly couldn't afford your price",
  unverifiable:"the proof link couldn't be opened to check",
};
export const COMPLIANCE_NOTE='You are responsible for complying with anti-spam law (for example CASL if you or the recipient are in Canada): LeadGrid does not check consent or exemptions for you.';
const CANCEL=new Error('Hunt stopped');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const host=u=>{try{return new URL(u).host.replace(/^www\./,'');}catch{return u||'';}};
const leadKey=l=>host(l.link)+'|'+(()=>{try{return new URL(l.link).pathname.replace(/\/+$/,'');}catch{return '';}})();
const nameKey=l=>(l.name||'').toLowerCase().replace(/[^a-z0-9]+/g,'');

// Adds a stage's reported Claude usage (server-estimated) to the hunt's running total.
function addUsage(r,u){
  if(!u||typeof u!=='object')return;
  r.cost+=Number(u.cost)||0; r.unpriced+=Number(u.unpriced)||0; r.calls+=Number(u.calls)||0; r.searches+=Number(u.webSearches)||0;
}
async function callStage(r,stage,payload,tries=2){
  for(let i=0;;i++){
    if(r.cancelled)throw CANCEL;
    try{
      const res=await apiFetch('/api/hunt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({stage,runId:r.runId,mode:r.mode,...payload})});
      const data=await res.json().catch(()=>({}));
      addUsage(r,data.usage); // failed attempts cost money too
      if(res.ok)return data;
      const err=new Error(data.error||(res.status+' '+res.statusText)); err.status=res.status;
      if(i<tries-1&&(res.status===429||res.status>=500)){
        await sleep(Math.min(+res.headers.get('Retry-After')||2*(i+1),20)*1000); continue;
      }
      throw err;
    }catch(e){
      if(e===CANCEL||e.status)throw e;
      if(i<tries-1){await sleep(2000);continue;}
      throw e;
    }
  }
}
// run fn over items, at most `limit` at once
async function pool(items,limit,fn){
  let i=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(i<items.length){const idx=i++;await fn(items[idx],idx);}}));
}
const slim=l=>({id:l.id,scoutId:l.scoutId,scout:l.scout,name:l.name,link:l.link,need:l.need,proof:l.proof,contact:l.contact,
  teardown:l.teardownNote||'',judgeNotes:l.judgeNotes||''});

/* ---- the hunt ---- */
function newRun(){
  return{running:true,cancelled:false,step:'',error:'',notes:[],round:0,
    runId:(crypto.randomUUID?crypto.randomUUID():String(Date.now())+Math.random().toString(16).slice(2)),
    mode:H.mode||'standard', // whichever mode was selected when Start hunt was clicked; travels with every stage call
    cost:0,unpriced:0,calls:0,searches:0,
    scouts:SCOUTS.map(s=>({...s,status:'wait',n:0,dropped:0,error:''})),
    leads:[],survivors:[],removed:[],
    judges:Object.fromEntries(JUDGES.map(j=>[j.id,'wait'])),
    ballots:[],ballotsDone:0,ballotsFailed:0,tally:[],
    finalRounds:[],top:[],drafts:{},draftError:'',runnerUps:[],topReason:'',disagreement:[],outcome:'',startedAt:Date.now()};
}

export async function startHunt(){
  if(H.run&&H.run.running)return;
  const brief=readBrief(); H.brief=brief;
  // The first messages end with your identity, mailing address and an unsubscribe line, so those are needed up front
  // (otherwise the draft stage would refuse after the whole hunt had been paid for).
  const need=[['offer','your offer'],['price','a rough price range'],['idealClient','your ideal client'],['area','an area'],
    ['senderName','your name'],['senderCompany','your business name'],['senderAddress','your mailing address'],['unsubscribe','an unsubscribe email or link']].filter(([k])=>!brief[k]);
  if(need.length){dbError('Before hunting, fill in: '+need.map(n=>n[1]).join(', ')+'.');return;}
  saveHunterBrief();
  const r=H.run=newRun(); paint();
  try{ await pipeline(r,brief); }
  catch(e){ if(e===CANCEL){r.outcome='stopped';}else{r.error=e.message||String(e);} }
  r.running=false; r.step='';
  paint();
  if(r.outcome==='found'||r.outcome==='none')persistHunt(r,brief);
}
export function stopHunt(){ if(H.run&&H.run.running){H.run.cancelled=true;H.run.step='Stopping…';paint();} }

async function pipeline(r,brief){
  /* 1+2 — scouts, then the Teardown; if fewer than 3 survive, the scouts go out again (max 2 extra rounds) */
  let lessons='';
  const maxExtraRounds=EXTRA_ROUNDS[r.mode]??EXTRA_ROUNDS.standard;
  for(let round=0;round<=maxExtraRounds;round++){
    r.round=round;
    r.step=round?`Scouts out again with the Teardown's notes (extra round ${round} of ${maxExtraRounds})`:'8 scouts are searching the live web…';
    r.scouts.forEach(s=>{s.status='wait';s.n=0;s.dropped=0;s.error='';});
    paint();
    const found=await runScouts(r,brief,lessons,round);
    r.leads.push(...found);
    if(found.length){ r.step=`The Teardown is opening ${found.length} proof link set${found.length===1?'':'s'}…`; paint(); await runTeardown(r,brief,found); }
    if(r.survivors.length>=3)break;
    lessons=lessonsFrom(r);
  }
  if(!r.survivors.length){ r.outcome='none'; return; }
  if(r.survivors.length<3)r.notes.push(`Only ${r.survivors.length} lead${r.survivors.length===1?'':'s'} survived the Teardown after the extra rounds.`);
  if(r.survivors.length>25){r.notes.push(`${r.survivors.length} leads survived — the judges scored the first 25.`);r.survivors=r.survivors.slice(0,25);}

  /* 3 — judges */
  r.step='3 judges are scoring the survivors (budget, fit, timing)…'; paint();
  await runJudges(r,brief);

  /* 4 — secret vote */
  r.step='All 12 are voting alone…'; paint();
  await runVotes(r,brief);

  /* 5 — final check, swapping out leads the Teardown agrees are weak (max 3 rounds) */
  await runFinalChecks(r,brief);

  /* 6 — unified opportunity score for the finalists (no AI call — see server/opportunityScore.js) */
  await runScoring(r);

  /* 7 — first messages */
  r.step='Drafting the first messages…'; paint();
  await runDrafts(r,brief);
  r.outcome='found';
}

async function runScouts(r,brief,lessons,round){
  const avoid=r.leads.map(l=>l.name);
  const out=[];
  await Promise.all(r.scouts.map(async s=>{
    s.status='run'; paint();
    try{
      const d=await callStage(r,'scout',{brief,scoutId:s.id,avoid,lessons});
      s.status='done'; s.n=(d.leads||[]).length; s.dropped=d.dropped||0;
      (d.leads||[]).forEach(l=>out.push({...l,id:`r${round}-${l.id}`}));
    }catch(e){
      if(e===CANCEL)throw e;
      s.status='fail'; s.error=e.message;
    }
    paint();
  }));
  // de-duplicate within this batch and against everything already found
  const seenLink=new Set(r.leads.map(leadKey)), seenName=new Set(r.leads.map(nameKey));
  const unique=[];
  for(const l of out){
    const lk=leadKey(l), nk=nameKey(l);
    if(seenLink.has(lk)||seenName.has(nk)){r.removed.push({lead:l,code:'duplicate',reason:'Found by more than one scout.'});continue;}
    seenLink.add(lk); seenName.add(nk); unique.push(l);
  }
  if(r.scouts.every(s=>s.status==='fail'))throw new Error('Every scout failed — '+(r.scouts[0].error||'check the Anthropic key and that web search is enabled for your account'));
  return unique;
}

async function runTeardown(r,brief,leads){
  const chunks=[]; for(let i=0;i<leads.length;i+=8)chunks.push(leads.slice(i,i+8));
  await pool(chunks,2,async chunk=>{
    try{
      const d=await callStage(r,'teardown',{brief,leads:chunk.map(slim)},2);
      const byId=new Map((d.verdicts||[]).map(v=>[v.id,v]));
      chunk.forEach(l=>{
        const v=byId.get(l.id);
        if(v&&v.keep){r.survivors.push({...l,teardownNote:v.reason||''});}
        else r.removed.push({lead:l,code:(v&&v.code)||'unverifiable',reason:(v&&v.reason)||'No verdict returned.'});
      });
    }catch(e){
      if(e===CANCEL)throw e;
      chunk.forEach(l=>r.removed.push({lead:l,code:'unverifiable',reason:'The Teardown step failed: '+e.message}));
      r.notes.push('A Teardown batch failed ('+e.message+') — those leads were dropped, not kept unchecked.');
    }
    paint();
  });
}

function lessonsFrom(r){
  const counts={}; r.removed.forEach(x=>{counts[x.code]=(counts[x.code]||0)+1;});
  const top=Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([c,n])=>`${n} removed because ${REMOVAL_LABEL[c]||c}`);
  const eg=r.removed.slice(-6).map(x=>`${x.lead.name}: ${x.reason}`);
  return [...top,...eg].join('\n');
}

async function runJudges(r,brief){
  const leads=r.survivors.map(slim);
  r.survivors.forEach(l=>{l.scores={};l.why={};});
  await Promise.all(JUDGES.map(async j=>{
    r.judges[j.id]='run'; paint();
    try{
      const d=await callStage(r,'judge',{brief,leads,judge:j.id});
      (d.scores||[]).forEach(s=>{const l=r.survivors.find(x=>x.id===s.id);if(l){l.scores[j.id]=s.score;l.why[j.id]=s.why;}});
      r.judges[j.id]='done';
    }catch(e){
      if(e===CANCEL)throw e;
      r.judges[j.id]='fail'; r.notes.push(`The ${j.name} judge failed (${e.message}) — scores from the other judges are used.`);
    }
    paint();
  }));
  if(JUDGES.every(j=>r.judges[j.id]==='fail'))throw new Error('All three judges failed — try again.');
  r.survivors.forEach(l=>{
    const v=Object.values(l.scores); l.total=v.reduce((a,b)=>a+b,0); l.avg=v.length?l.total/v.length:0;
    l.judgeNotes=JUDGES.filter(j=>l.scores[j.id]!=null).map(j=>`${j.name} ${l.scores[j.id]}/10 (${l.why[j.id]})`).join('; ');
  });
}

async function runVotes(r,brief){
  const pack=r.survivors.map(slim);
  const points={}; r.survivors.forEach(l=>{points[l.id]={id:l.id,points:0,firsts:0};});
  await Promise.all(VOTERS.map(async v=>{
    try{
      const d=await callStage(r,'vote',{brief,leads:pack,voter:v});
      r.ballots.push({voter:v.id,label:v.label,ranking:d.ranking||[],why:d.why||''});
      (d.ranking||[]).forEach((id,i)=>{ if(points[id]){points[id].points+=3-i; if(i===0)points[id].firsts++;} });
      r.ballotsDone++;
    }catch(e){
      if(e===CANCEL)throw e;
      r.ballotsFailed++; r.notes.push(`${v.label} could not vote (${e.message}).`);
    }
    r.step=`All 12 are voting alone… ${r.ballotsDone+r.ballotsFailed}/12 ballots in`; paint();
  }));
  if(!r.ballotsDone)throw new Error('No ballots came back — try again.');
  r.tally=Object.values(points).sort((a,b)=>b.points-a.points||b.firsts-a.firsts||(leadOf(r,b.id).total||0)-(leadOf(r,a.id).total||0));
}
const leadOf=(r,id)=>r.survivors.find(l=>l.id===id)||{};

async function runFinalChecks(r,brief){
  let top=r.tally.slice(0,3).map(t=>t.id);
  const tried=new Set(top);
  for(let round=1;round<=3;round++){
    r.step=`Final check, round ${round}: would each of the 12 stake their name on these ${top.length}?`; paint();
    const pack=top.map(id=>slim(leadOf(r,id)));
    const answers=[];
    await Promise.all(VOTERS.map(async v=>{
      try{ answers.push({...(await callStage(r,'final',{brief,leads:pack,voter:v})),label:v.label}); }
      catch(e){ if(e===CANCEL)throw e; r.notes.push(`${v.label} could not answer the final check (${e.message}).`); }
    }));
    const noes=answers.filter(a=>a.answer==='no');
    const fr={round,top:[...top],responded:answers.length,yes:answers.length-noes.length,noes:noes.map(n=>({label:n.label,leadId:n.leadId,reason:n.reason})),rulings:[]};
    r.finalRounds.push(fr);
    if(!noes.length)break;
    const objections=noes.filter(n=>n.leadId).map(n=>({leadId:n.leadId,reason:n.reason}));
    if(objections.length){
      try{ fr.rulings=(await callStage(r,'ruling',{brief,leads:pack,objections})).rulings||[]; }
      catch(e){ if(e===CANCEL)throw e; r.notes.push('The Teardown could not rule on the objections ('+e.message+').'); }
    }
    const agreed=fr.rulings.filter(x=>x.agree).map(x=>x.leadId);
    if(!agreed.length||round===3)break;
    // swap each lead the Teardown agrees is weak for the next highest-voted one
    top=top.filter(id=>!agreed.includes(id));
    for(const t of r.tally){ if(top.length>=3)break; if(!tried.has(t.id)){top.push(t.id);tried.add(t.id);} }
    if(!top.length)break;
  }
  const last=r.finalRounds[r.finalRounds.length-1];
  r.top=top.map(id=>{
    const l=leadOf(r,id), t=r.tally.find(x=>x.id===id)||{points:0};
    // "yes" for a lead = everyone who answered, minus any "no" aimed at it (or at no lead in particular)
    const against=last?last.noes.filter(n=>!n.leadId||n.leadId===id).length:0;
    return{...l,points:t.points,yes:last?last.responded-against:0,of:last?last.responded:0};
  });
  r.disagreement=last?last.noes.map(n=>({...n,leadName:(leadOf(r,n.leadId)||{}).name||'the picks overall',
    ruling:(last.rulings.find(x=>x.leadId===n.leadId)||{}).why||''})):[];
  r.runnerUps=r.tally.filter(t=>!top.includes(t.id)).slice(0,2).map(t=>leadOf(r,t.id).name).filter(Boolean);
  const counts={}; r.removed.forEach(x=>{counts[x.code]=(counts[x.code]||0)+1;});
  const [code,n]=Object.entries(counts).sort((a,b)=>b[1]-a[1])[0]||[];
  r.topReason=code?`${n} of ${r.removed.length} removed leads: ${REMOVAL_LABEL[code]||code}.`:'';
}

// Unified opportunity score (Phase 2) for the finalists only — cheap and instant (no Claude call),
// so it runs on every hunt. Sends back the judge scores and proof the server already gave us for
// these leads, plus whether an earlier round raised an unresolved objection to one of them
// (r.disagreement) — the server derives the actual score from these, never from a number we send.
async function runScoring(r){
  if(!r.top.length)return;
  const disputed=new Set(r.disagreement.map(d=>d.leadId).filter(Boolean));
  const payload=r.top.map(l=>({id:l.id,need:l.need,proof:l.proof,scores:l.scores||{},disputed:disputed.has(l.id)}));
  try{
    const d=await callStage(r,'score',{leads:payload});
    (d.scores||[]).forEach(s=>{const l=r.top.find(x=>x.id===s.id); if(l)l.opportunity=s;});
  }catch(e){
    if(e===CANCEL)throw e;
    r.notes.push("Could not compute the unified opportunity score ("+e.message+") — each lead's vote tally is still shown.");
  }
}

async function runDrafts(r,brief){
  try{
    const d=await callStage(r,'draft',{brief,leads:r.top.map(slim)});
    (d.drafts||[]).forEach(x=>{r.drafts[x.id]={message:x.message,words:x.words};});
    r.suppressed=r.suppressed||{}; (d.skipped||[]).forEach(x=>{r.suppressed[x.id]={address:x.address,reason:x.reason};}); // the server left these out: contact is on the suppression list
  }catch(e){ if(e===CANCEL)throw e; r.draftError=e.message; }
}
export async function redraft(){
  const r=H.run; if(!r||r.running||!r.top.length)return;
  r.running=true; r.draftError=''; r.step='Drafting the first messages…'; paint();
  H.brief=readBrief(); // pick up sender details filled in after the hunt
  await runDrafts(r,H.brief); r.running=false; r.step=''; paint();
  if(r.id)sb.from('hunts').update({cost:r.cost,cost_unpriced:r.unpriced}).eq('id',r.id).then(()=>{},()=>{}); // the redraft cost money too
}

/* ---- persistence: hunt history ---- */
async function persistHunt(r,brief){
  const summary=r.outcome==='none'?'No leads survived the Teardown':r.top.map(t=>t.name).join(' · ');
  const result={...r,running:false,cancelled:false};
  const {data,error}=await sb.from('hunts').insert({brief,status:r.outcome==='none'?'none_found':'done',summary,result,cost:r.cost,cost_unpriced:r.unpriced}).select('id').single();
  if(error){dbError('Could not save this hunt — '+error.message+' (has the client_hunter migration been applied?)');return;}
  r.id=data&&data.id; await loadHunts(); paintHistory();
}
async function loadHunts(){
  const {data,error}=await sb.from('hunts').select('id,created_at,summary,status,cost,cost_unpriced').order('created_at',{ascending:false}).limit(10);
  if(!error)H.history=data||[];
  H.historyLoaded=true;
}
export async function openHunt(id){
  const {data,error}=await sb.from('hunts').select('result,brief').eq('id',id).single();
  if(error){dbError('Could not open that hunt — '+error.message);return;}
  if(H.run&&H.run.running){dbError('A hunt is running — stop it first.');return;}
  H.run={...newRun(),...data.result,running:false,cancelled:false,id}; paint();
  const el=$('#hunterrun'); if(el)el.scrollIntoView({behavior:'smooth',block:'start'});
}

/* ---- add to CRM ---- */
export function addHunterLead(i){
  const r=H.run, l=r&&r.top[i]; if(!l)return;
  const sourceId='h_'+hash(leadKey(l));
  const mark=()=>{const b=$('#hadd-'+i);if(b)b.outerHTML='<span style="color:var(--won);font-size:12px;font-weight:600">✓ In CRM</span>';};
  if(alreadyInCRM(sourceId)){mark();return;}
  const rep=pickRepForNewLead();
  if(!rep){dbError('Add a rep before adding leads to your CRM — see the Reps tab.');return;}
  const d=r.drafts[l.id]||{};
  const notes=[`Client Hunter — ${new Date().toISOString().slice(0,10)}`,`Need: ${l.need}`,'Proof:',
    ...l.proof.map(p=>`- ${p.url} — ${p.shows} (${p.date})`),`Contact route: ${l.contact}`,
    d.message?`\nDrafted first message:\n${d.message}`:''].join('\n');
  const avg=l.avg||5;
  const nl={id:'l_'+sourceId+'_'+Date.now(),sourceId,name:l.name,cat:'Local business',city:H.brief.area,province:'',postal:'',street:'',address:'',
    lat:null,lng:null,phone:'',website:true,web:l.link,rating:0,reviewCount:0,value:null,
    email:/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l.contact)?l.contact:null,status:'',siteAudit:null,socials:{},reviews:[],hot:false,
    score:Math.max(1,Math.min(100,Math.round(avg*10))),
    gaps:[{type:'hunter',tag:l.need.length>48?l.need.slice(0,47)+'…':l.need,sev:Math.min(1,avg/10)}],
    gapSummary:l.need,demandSignal:null,stage:'new',rep:rep.id,notes,nextAction:'',nextActionAt:null,
    // Unified opportunity score (Phase 2), from the server's 'score' stage (runScoring) — the
    // legacy `score` above is untouched so existing sort/filter/assistant behavior doesn't change.
    opportunityScore:l.opportunity?l.opportunity.score:null,opportunity:l.opportunity||null};
  addedProspects.add(sourceId); LEADS.push(nl); mark(); updateBadges();
  saveNewLead(nl,sourceId,'Added from Client Hunter — '+l.need);
}
export function copyHunterMessage(i){
  const r=H.run, l=r&&r.top[i], d=l&&r.drafts[l.id]; if(!d)return;
  const sup=suppressionForContact(l); if(sup){dbError(sup.address+' is on your suppression list — not copying a message.');return;}
  navigator.clipboard.writeText(d.message).then(()=>{const b=$('#hcopy-'+i);if(b){b.textContent='Copied ✓';setTimeout(()=>{if(b)b.textContent='Copy message';},1800);}})
    .catch(()=>dbError('Could not copy — select the text and copy it manually.'));
}

/* ---- rendering ---- */
export function renderHunter(){
  const b=H.brief;
  const inp=(id,label,val,ph,wide)=>`<div style="flex:${wide?'2 1 320px':'1 1 200px'};min-width:0"><div class="flbl">${label}</div><input id="${id}" value="${escAttr(val)}" placeholder="${escAttr(ph||'')}" class="hinput"></div>`;
  const txt=(id,label,val,ph,hint)=>`<div style="flex:1 1 280px;min-width:0"><div class="flbl">${label}</div><textarea id="${id}" rows="3" placeholder="${escAttr(ph||'')}" class="hinput" style="resize:vertical">${esc(val)}</textarea>${hint?`<div style="color:var(--dim);font-size:11px;margin-top:3px">${hint}</div>`:''}</div>`;
  $('#v-hunter').innerHTML=`<div class="viewhead"><div><div class="t">Client Hunter</div><div class="s">12 Claudes find your next paying client — 8 scouts search the live web, a Teardown critic removes weak leads, 3 judges score the rest, then all 12 vote in secret. Drafts only: nothing is ever sent.</div></div></div>
    <div class="card" style="margin-bottom:16px">
      <h3>The brief <span class="link" data-action="save-brief">Save as default</span> <span class="link" data-action="start-onboarding" style="margin-left:10px">Guided setup</span></h3>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        ${inp('hb-offer','What you sell',b.offer,'In plain words',true)}${inp('hb-price','Rough price range',b.price,'e.g. $1,500–$4,000 per project')}
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        ${inp('hb-ideal','Ideal client',b.idealClient,'The kind of business or person you help best',true)}${inp('hb-area','Area',b.area,'A town or region, or "online"')}
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        ${inp('hb-proof','Proof (optional)',b.proof,'One past result or example of your work',true)}
      </div>
      <details style="margin-bottom:14px"><summary style="cursor:pointer;color:var(--muted);font-size:12.5px">Targeting (ICP) — optional, sharpens who the Hunter and Finder look for</summary>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:10px">${inp('hb-customertype','Your business type',b.customerType,'e.g. Web design agency, marketing agency, local business')}${inp('hb-size','Target business size',b.targetSize,'e.g. 1–20 staff, independent, no chains')}</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:12px">${txt('hb-industries','Target industries (one per line)',(b.industries||[]).join('\n'),'Dental\nHair salons')}${txt('hb-exclusions','Exclude (one per line)',(b.exclusions||[]).join('\n'),'Franchises\nAlready has an agency')}</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:12px">${txt('hb-problems','Problems/opportunities to look for',b.problems,'What kind of gap or signal matters most to you')}${txt('hb-signals','Positive buying signals',b.signals,'What tells you they are ready to buy now')}</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:12px">${txt('hb-minevidence','Minimum evidence expected',b.minEvidence,'How sure the Teardown should be before trusting a lead')}${txt('hb-custom','Custom targeting instructions (optional)',b.customInstructions,'Anything else to steer the search')}</div>
        <div style="color:var(--dim);font-size:11px;margin-top:4px">These never override the proof, evidence and safety rules every stage already enforces — see CLAUDE.md.</div>
      </details>
      <details style="margin-bottom:14px"${(!b.senderName||!b.senderCompany||!b.senderAddress||!b.unsubscribe)?' open':''}><summary style="cursor:pointer;color:var(--muted);font-size:12.5px">Who messages and emails are written as</summary>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:10px">${inp('hb-name','Your name',b.senderName)}${inp('hb-company','Business name',b.senderCompany)}${inp('hb-site','Website',b.senderSite)}${inp('hb-city','City',b.senderCity)}</div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:12px">${inp('hb-address','Mailing address',b.senderAddress,'Street, city, province, postal code',true)}${inp('hb-unsub','Unsubscribe email or link',b.unsubscribe,'you@yourdomain.com or https://…',true)}</div>
        <div style="color:var(--dim);font-size:12px;margin-top:8px">Every generated message — here and in the CRM drawer — ends with your name, business, mailing address and an unsubscribe line built from these fields. LeadGrid does not process unsubscribes: you must honour them yourself. ${COMPLIANCE_NOTE}</div>
      </details>
      <div style="margin-bottom:14px">
        <div class="flbl">Research mode</div>
        <div class="seg" id="hunt-mode-group">${RESEARCH_MODES.map(m=>`<button class="${H.mode===m.id?'on':''}" data-action="hunt-mode" data-id="${m.id}" title="${escAttr(m.blurb)}">${m.label}</button>`).join('')}</div>
        <div id="hunt-mode-blurb" style="color:var(--dim);font-size:12px;margin-top:6px">${esc((RESEARCH_MODES.find(m=>m.id===H.mode)||RESEARCH_MODES[1]).blurb)}</div>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <button class="btn" id="hunt-go" data-action="start-hunt">${ic('search','#fff')} Start hunt</button>
        <button class="btn ghost" id="hunt-stop" data-action="stop-hunt" style="display:none">${ic('x')} Stop</button>
        <span id="hb-saved" style="font-size:12px;color:var(--won)"></span>
        <span style="font-size:12px;color:var(--dim);flex:1;min-width:200px">${DEMO?'Demo: this replays a scripted hunt about fictional businesses in about ten seconds. Nothing is searched live and no Claude calls are made; a real hunt makes roughly 50 and takes several minutes.':'A hunt makes roughly 50 Claude calls and takes several minutes. Use only public business information; check the cold-outreach rules where you and the recipient live before sending anything.'}</span>
      </div>
    </div>
    <div id="hunterrun"></div>
    <div id="hunterhistory"></div>`;
  paint(); paintHistory();
  if(!H.historyLoaded)loadHunts().then(paintHistory);
}

// Updates just the mode picker + its blurb in place, so clicking a mode doesn't re-render (and
// lose) anything the user has typed into the brief fields.
function paintModePicker(){
  const m=RESEARCH_MODES.find(x=>x.id===H.mode)||RESEARCH_MODES[1];
  document.querySelectorAll('#hunt-mode-group button').forEach(btn=>btn.classList.toggle('on',btn.dataset.id===m.id));
  const blurb=$('#hunt-mode-blurb'); if(blurb)blurb.textContent=m.blurb;
}

function paint(){
  const el=$('#hunterrun'); if(!el)return;
  const r=H.run;
  const go=$('#hunt-go'), stop=$('#hunt-stop');
  if(go){go.disabled=!!(r&&r.running);go.style.opacity=r&&r.running?.6:1;}
  if(stop)stop.style.display=r&&r.running?'':'none';
  el.innerHTML=r?renderRun(r):'';
}
function paintHistory(){
  const el=$('#hunterhistory'); if(!el)return;
  if(!H.history.length){el.innerHTML='';return;}
  el.innerHTML=`<div class="card" style="margin-top:16px"><h3>Past hunts</h3>${H.history.map(h=>`<div class="hrow" tabindex="0" data-action="open-hunt" data-id="${escAttr(h.id)}"><span class="mono" style="color:var(--dim);font-size:12px;white-space:nowrap">${new Date(h.created_at).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(h.summary||'')}</span>${h.cost==null?'':`<span class="mono" style="color:var(--dim);font-size:12px;white-space:nowrap" title="Estimated Claude cost of this hunt">${usd(h.cost)}${h.cost_unpriced?'+':''}</span>`}<span style="color:var(--blue-2);font-size:12px">Open</span></div>`).join('')}</div>`;
}

const dot=s=>s==='done'?'✓':s==='run'?'…':s==='fail'?'✕':'·';
const chip=(label,s,extra)=>`<span class="hchip ${escAttr(s)}" title="${escAttr(extra||'')}">${dot(s)} ${esc(label)}${extra&&s==='done'?` <b>${esc(extra)}</b>`:''}</span>`;

function renderRun(r){
  const live=r.running;
  const mins=Math.max(0,Math.round((Date.now()-r.startedAt)/60000));
  const steps=[];
  steps.push(`<div class="hstep"><div class="hk">1 · Scouts${r.round?` <small>(round ${r.round+1})</small>`:''}</div><div class="hchips">${r.scouts.map(s=>chip(s.name,s.status,s.status==='done'?String(s.n):s.error)).join('')}</div></div>`);
  if(r.leads.length||r.removed.length)steps.push(`<div class="hstep"><div class="hk">2 · Teardown</div><div>${r.leads.length} lead${r.leads.length===1?'':'s'} found · <b style="color:var(--won)">${r.survivors.length} survived</b> · ${r.removed.length} removed</div></div>`);
  if(r.survivors.length&&(live||r.top.length))steps.push(`<div class="hstep"><div class="hk">3 · Judges</div><div class="hchips">${JUDGES.map(j=>chip(j.name,r.judges[j.id])).join('')}</div></div>`);
  if(r.ballotsDone||r.ballotsFailed)steps.push(`<div class="hstep"><div class="hk">4 · Secret vote</div><div>${r.ballotsDone} of 12 ballots counted${r.ballotsFailed?` · ${r.ballotsFailed} failed`:''}</div></div>`);
  if(r.finalRounds.length)steps.push(`<div class="hstep"><div class="hk">5 · Final check</div><div>${r.finalRounds.map(f=>`Round ${f.round}: ${f.yes} of ${f.responded} yes${f.noes.length?` — ${f.noes.length} “no”`:''}${f.rulings.some(x=>x.agree)?' (Teardown agreed, swapped)':''}`).join(' → ')}</div></div>`);
  const head=live
    ? `<div class="hlive"><span class="hspin"></span><b>${esc(r.step||'Working…')}</b><span style="color:var(--dim);font-size:12px">${mins?mins+' min':''}</span></div>`
    : r.error?`<div style="color:#F87171;font-size:13px;margin-bottom:10px"><b>Hunt stopped:</b> ${esc(r.error)}</div>`
    : r.outcome==='stopped'?'<div style="color:var(--muted);font-size:13px;margin-bottom:10px">Hunt stopped before finishing.</div>':'';
  const notes=r.notes.length?`<div class="hnotes">${r.notes.slice(0,6).map(n=>'• '+esc(n)).join('<br>')}</div>`:'';
  let body='';
  if(r.outcome==='none')body=`<div class="empty" style="padding:24px">${ic('search','#5C6E8A',34)}<div>No lead survived the Teardown.</div><div style="font-size:12px;margin-top:4px">${esc(r.topReason||lessonsFrom(r).split('\n')[0]||'Try a wider area, a broader ideal client, or a lower price range.')}</div></div>`;
  if(r.outcome==='found')body=renderTop(r);
  const costLine=r.calls?`<div style="color:var(--muted);font-size:12px;margin:-4px 0 10px" title="Estimated from list prices; the real bill may differ">${live?'Cost so far':'Hunt cost'}: <b>${usd(r.cost)}</b> <span style="color:var(--dim)">(estimate · ${r.calls} Claude call${r.calls===1?'':'s'}${r.searches?` · ${r.searches} web search${r.searches===1?'':'es'}`:''}${r.unpriced?` · ${r.unpriced} unpriced`:''})</span></div>`:'';
  const modeLabel=(RESEARCH_MODES.find(m=>m.id===r.mode)||RESEARCH_MODES[1]).label;
  return `<div class="card" style="margin-bottom:16px"><h3>${live?'Hunt in progress':'Hunt results'} <span style="font-size:11px;font-weight:400;color:var(--dim)">· ${esc(modeLabel)} mode</span></h3>${head}${costLine}<div class="hsteps">${steps.join('')}</div>${notes}</div>${body}${!live&&r.removed.length?renderRemoved(r):''}`;
}

function contactHtml(c){
  const v=String(c||'');
  if(/^https?:\/\//i.test(v))return `<a href="${escAttr(safeHref(v))}" target="_blank" rel="noopener">${esc(host(v))} ${ic('ext','#4D9FFF',12)}</a>`;
  return esc(v);
}
function supNote(l,r){
  const s=suppressionForContact(l)||((r.suppressed||{})[l.id]&&{address:r.suppressed[l.id].address,reason:r.suppressed[l.id].reason});
  return s?` <span class="supchip">⛔ on your suppression list (${esc((REASONS[s.reason]||s.reason).toLowerCase())})</span>`:'';
}
function renderTop(r){
  const cards=r.top.map((l,i)=>{
    const sup=suppressionForContact(l)||(r.suppressed||{})[l.id];
    const d=r.drafts[l.id], added=alreadyInCRM('h_'+hash(leadKey(l)));
    return `<div class="card hcard"><div class="hrank">${i+1}</div><div style="flex:1;min-width:0">
      <div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap"><b style="font-family:var(--disp);font-size:16px">${esc(l.name)}</b><a href="${escAttr(safeHref(l.link))}" target="_blank" rel="noopener" style="font-size:12px">${esc(host(l.link))} ${ic('ext','#4D9FFF',12)}</a>${l.opportunity?scorePill(l.opportunity.score,opportunityLine(l.opportunity)):''}</div>
      <div class="hrow2"><span class="hk">Why they'll pay</span>${esc(l.need)}</div>
      <div class="hrow2"><span class="hk">Proof</span><ul class="hlist">${l.proof.map(p=>`<li><a href="${escAttr(safeHref(p.url))}" target="_blank" rel="noopener">${esc(host(p.url))}</a> — ${esc(p.shows)} <span style="color:var(--dim)">(${esc(p.date||'undated')})</span></li>`).join('')}</ul></div>
      <div class="hrow2"><span class="hk">Vote</span>${esc(l.points)} points · ${esc(l.yes)} of ${esc(l.of)} said yes${l.scores?` · judges: ${JUDGES.filter(j=>l.scores[j.id]!=null).map(j=>`${j.name} ${esc(l.scores[j.id])}`).join(', ')}`:''}</div>
      <div class="hrow2"><span class="hk">Contact</span>${contactHtml(l.contact)}${supNote(l,r)}</div>
      <div class="hrow2"><span class="hk">First message</span>${d?`<div class="hmsg">${esc(d.message)}</div><div style="color:var(--dim);font-size:11.5px;margin-top:4px">${esc(d.words)} words · draft only — you send it</div>`:`<span style="color:var(--dim)">${r.draftError?`Drafting failed (${esc(r.draftError)}) — <a style="cursor:pointer" data-action="redraft">retry</a>`:(sup?'Not drafted — on your suppression list.':'No draft yet.')}</span>`}</div>
      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        ${d&&!sup?`<button class="btn ghost" id="hcopy-${i}" data-action="copy-message" data-id="${i}">Copy message</button>`:''}
        ${added?'<span style="color:var(--won);font-size:12px;font-weight:600;align-self:center">✓ In CRM</span>':`<button class="btn" id="hadd-${i}" data-action="add-hunter-lead" data-id="${i}">${ic('plus','#fff')} Add to CRM</button>`}
      </div>
      ${d?`<div class="compnote">${esc(COMPLIANCE_NOTE)}</div>`:''}</div></div>`;
  }).join('');
  const dis=r.disagreement.length?`<div class="card" style="margin-bottom:16px;border-color:rgba(245,165,36,.45)"><h3>Not everyone agreed</h3><div style="color:var(--muted);font-size:12.5px;margin-bottom:8px">The final check did not end unanimous. Here is every “no”, unedited:</div>${r.disagreement.map(n=>`<div style="font-size:13px;margin-bottom:8px"><b>${esc(n.label)}</b> on <b>${esc(n.leadName)}</b>: ${esc(n.reason)}${n.ruling?`<div style="color:var(--dim);font-size:12px">Teardown: ${esc(n.ruling)}</div>`:''}</div>`).join('')}</div>`:'';
  return `<div class="viewhead" style="margin:4px 2px 10px"><div class="t" style="font-size:18px">Your top ${r.top.length}</div></div>${dis}${cards}
    <div style="color:var(--muted);font-size:13px;margin:4px 2px 16px;line-height:1.7">${r.runnerUps.length?`<div><b>Runners-up:</b> ${r.runnerUps.map(esc).join(', ')}.</div>`:''}${r.topReason?`<div><b>Most common Teardown removal:</b> ${esc(r.topReason)}</div>`:''}</div>`;
}
function renderRemoved(r){
  return `<details class="card" style="margin-bottom:16px"><summary style="cursor:pointer;font-weight:600;font-size:13px">What the Teardown removed (${r.removed.length})</summary><div style="margin-top:10px">${r.removed.map(x=>`<div style="font-size:12.5px;margin-bottom:6px"><b>${esc(x.lead.name)}</b> <span style="color:var(--dim)">— ${esc(REMOVAL_LABEL[x.code]||x.code)}.</span> ${esc(x.reason)}</div>`).join('')}</div></details>`;
}

delegate($('#v-hunter'),{
  'save-brief':()=>saveHunterBrief(),
  'start-onboarding':()=>startOnboarding(),
  'hunt-mode':({id})=>{H.mode=id;paintModePicker();},
  'start-hunt':()=>startHunt(),
  'stop-hunt':()=>stopHunt(),
  'redraft':()=>redraft(),
  'open-hunt':({id})=>openHunt(id),
  'copy-message':({id})=>copyHunterMessage(Number(id)),
  'add-hunter-lead':({id})=>addHunterLead(Number(id)),
});
