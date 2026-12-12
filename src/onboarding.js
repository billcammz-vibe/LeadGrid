// Guided ICP onboarding (Phase 5). A short, skippable wizard that fills in the same brief
// src/hunter.js already owns and persists (see its "Universal ICP" header comment) — nothing here
// is a separate configuration. Templates are starting points, not fixed categories: every field
// stays editable, here and later in the Hunter view's own "Targeting (ICP)" section.
import {$,esc,escAttr} from './helpers.js';
import {icp,saveICP} from './hunter.js';
import {go} from './router.js';
import {delegate} from './actions.js';

const TEMPLATES=[
  {id:'webdesign',label:'Web design / freelance',blurb:'Businesses with outdated sites, weak mobile experience, or no booking system.',icp:{
    customerType:'Web design freelancer or agency',
    offer:'Modern, mobile-friendly websites with online booking',
    idealClient:'Local businesses whose current site is old, slow or hard to use on a phone',
    industries:['Dental','Hair & beauty','Restaurants','Home services'],
    targetSize:'Independent or small chain (1–20 staff)',
    problems:'No mobile-friendly site, no online booking, slow load times, outdated design',
    signals:'Recently opened, bad reviews mentioning the website or booking, hiring for front-desk roles',
    exclusions:['Franchise head office','Already redesigned in the last year'],
    minEvidence:'A specific, dated problem with their current site or booking flow',
  }},
  {id:'marketing',label:'Marketing / sales agency',blurb:'Businesses matching a target market with real commercial potential.',icp:{
    customerType:'Marketing or sales agency',
    offer:'Lead generation and marketing services',
    idealClient:'Growing businesses that could convert more of their existing traffic or leads',
    industries:['Real estate','Legal','Fitness','E-commerce'],
    targetSize:'Established, growing, likely has a marketing budget',
    problems:'Low online visibility, no consistent lead flow, unanswered inquiries',
    signals:'New funding, a second location, hiring sales staff, press coverage',
    exclusions:['Enterprise / publicly traded','Already working with a known agency'],
    minEvidence:'A concrete growth or demand signal, not just "could benefit from marketing"',
  }},
  {id:'local',label:'Local business (customers & referrals)',blurb:'Find potential customers, referral partners, or local growth opportunities.',icp:{
    customerType:'Local business looking for customers or referral partners',
    offer:'',
    idealClient:'Nearby businesses or households that fit my usual customer profile',
    industries:[],
    targetSize:'',
    problems:'People or businesses actively asking for what I offer',
    signals:'Public requests for help, recent moves into the area, reviews naming an unmet need',
    exclusions:[],
    minEvidence:'A public post or review naming the actual need',
  }},
  {id:'blank',label:'Start from scratch',blurb:"Skip the templates — I'll fill in my own targeting.",icp:{}},
];

const EMPTY_ICP={offer:'',idealClient:'',area:'',customerType:'',industries:[],targetSize:'',problems:'',signals:'',exclusions:[],minEvidence:'',customInstructions:'',proof:''};
const O={step:0,draft:{...EMPTY_ICP},templateId:null};

export function startOnboarding(){
  O.draft={...EMPTY_ICP,...icp()}; // revisiting: start from whatever is already saved
  O.step=0; O.templateId=null;
  go('onboarding');
}

function readStep(step){
  if(step===2){
    ['offer','idealClient','area','customerType','targetSize'].forEach(k=>{const el=document.getElementById('ob-'+k.toLowerCase());if(el)O.draft[k]=el.value.trim();});
    const ind=$('#ob-industries'); if(ind)O.draft.industries=ind.value.split('\n').map(s=>s.trim()).filter(Boolean).slice(0,20).map(s=>s.slice(0,80));
  }
  if(step===3){
    ['problems','signals','minEvidence','customInstructions','proof'].forEach(k=>{const el=document.getElementById('ob-'+k.toLowerCase());if(el)O.draft[k]=el.value.trim();});
    const exc=$('#ob-exclusions'); if(exc)O.draft.exclusions=exc.value.split('\n').map(s=>s.trim()).filter(Boolean).slice(0,20).map(s=>s.slice(0,80));
  }
}

export function onboardingNext(){ readStep(O.step); O.step=Math.min(O.step+1,4); renderOnboarding(); }
export function onboardingBack(){ readStep(O.step); O.step=Math.max(O.step-1,0); renderOnboarding(); }
export function onboardingSkip(){ go('dashboard'); }
export function pickTemplate(id){
  const t=TEMPLATES.find(x=>x.id===id); if(!t)return;
  O.templateId=id;
  O.draft={...O.draft,...t.icp};
  O.step=2; renderOnboarding();
}
export async function finishOnboarding(){
  readStep(O.step);
  await saveICP({...O.draft,icpReviewed:true}); // went through the wizard end to end — see hunter.js's DEFAULT_BRIEF comment
  go('dashboard');
}
export async function saveAndExit(){
  readStep(O.step);
  await saveICP({...O.draft,icpReviewed:true}); // reviewed, even if left unfinished — not a "legacy, never seen" brief anymore
  go('hunter');
}

const field=(id,label,val,ph,wide)=>`<div style="flex:${wide?'2 1 320px':'1 1 220px'};min-width:0"><div class="flbl">${label}</div><input id="ob-${id.toLowerCase()}" value="${escAttr(val||'')}" placeholder="${escAttr(ph||'')}" class="hinput"></div>`;
const area=(id,label,val,ph,hint)=>{
  const text=Array.isArray(val)?val.join('\n'):(val||'');
  return `<div style="flex:1 1 280px;min-width:0"><div class="flbl">${label}</div><textarea id="ob-${id}" rows="3" placeholder="${escAttr(ph||'')}" class="hinput" style="resize:vertical">${esc(text)}</textarea>${hint?`<div style="color:var(--dim);font-size:11px;margin-top:3px">${esc(hint)}</div>`:''}</div>`;
};

function stepWelcome(){
  return `<div class="card" style="max-width:640px">
    <h3>Set up your ideal customer profile</h3>
    <p style="color:var(--muted);font-size:14px;line-height:1.6">An <b>ideal customer profile (ICP)</b> is just a plain description of who you're actually trying to reach — what you offer, who needs it, where they are, and what tells you they're ready to buy. LeadGrid's Client Hunter and Lead Finder both use it to look for the right businesses instead of just "anyone local."</p>
    <p style="color:var(--muted);font-size:14px;line-height:1.6">It takes about two minutes, every field is optional except the basics, and you can change any of it later from the Client Hunter page.</p>
    <div style="display:flex;gap:10px;margin-top:16px">
      <button class="btn" data-action="ob-next">Get started</button>
      <button class="btn ghost" data-action="ob-skip">Skip for now</button>
    </div>
  </div>`;
}
function stepTemplate(){
  return `<div class="card" style="max-width:720px">
    <h3>Start from a template, or from scratch</h3>
    <p style="color:var(--muted);font-size:13px;margin-bottom:12px">These are starting points, not fixed categories — every field is yours to change on the next screens.</p>
    <div style="display:flex;flex-direction:column;gap:8px">
      ${TEMPLATES.map(t=>`<button class="btn ghost" style="text-align:left;padding:12px 14px;height:auto" data-action="ob-pick" data-id="${t.id}">
        <div style="font-weight:600">${esc(t.label)}</div><div style="color:var(--dim);font-size:12.5px;margin-top:2px">${esc(t.blurb)}</div>
      </button>`).join('')}
    </div>
    <div style="margin-top:14px"><button class="btn ghost" data-action="ob-back">Back</button></div>
  </div>`;
}
function stepCore(){
  const d=O.draft;
  return `<div class="card" style="max-width:720px">
    <h3>The basics</h3>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${field('customerType','Your business type',d.customerType,'e.g. Web design agency, marketing agency, local business',true)}
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${field('offer','What you sell',d.offer,'In plain words',true)}
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${field('idealClient','Ideal client',d.idealClient,'The kind of business or person you help best',true)}${field('area','Area',d.area,'A town or region, or "online"')}
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${area('industries','Target industries (optional, one per line)',d.industries,'Dental\nHair salons')}${field('targetSize','Target business size (optional)',d.targetSize,'e.g. 1–20 staff, independent')}
    </div>
    <div style="display:flex;gap:10px;margin-top:4px">
      <button class="btn ghost" data-action="ob-back">Back</button>
      <button class="btn" data-action="ob-next">Next</button>
      <button class="btn ghost" data-action="ob-save-exit">Save &amp; finish later</button>
    </div>
  </div>`;
}
function stepSignals(){
  const d=O.draft;
  return `<div class="card" style="max-width:720px">
    <h3>What to look for (optional)</h3>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${area('problems','Problems or opportunities to look for',d.problems,'What kind of gap matters most to you')}${area('signals','Positive buying signals',d.signals,'What tells you they are ready to buy now')}
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${area('exclusions','Exclude (one per line)',d.exclusions,'Franchises\nAlready has an agency')}${area('minevidence','Minimum evidence expected',d.minEvidence,'How sure you want the Hunter to be before trusting a lead')}
    </div>
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      ${area('custominstructions','Custom targeting instructions (optional)',d.customInstructions,'Anything else to steer the search')}${area('proof','Proof (optional)',d.proof,'One past result or example of your work')}
    </div>
    <div style="display:flex;gap:10px;margin-top:4px">
      <button class="btn ghost" data-action="ob-back">Back</button>
      <button class="btn" data-action="ob-next">Review</button>
      <button class="btn ghost" data-action="ob-save-exit">Save &amp; finish later</button>
    </div>
  </div>`;
}
function reviewRow(label,val){
  const v=Array.isArray(val)?val.join(', '):val;
  return v?`<div style="margin-bottom:8px"><span style="color:var(--dim);font-size:12px">${esc(label)}</span><div style="font-size:13.5px">${esc(v)}</div></div>`:'';
}
function stepReview(){
  const d=O.draft;
  return `<div class="card" style="max-width:720px">
    <h3>Review your targeting</h3>
    ${reviewRow('Your business type',d.customerType)}${reviewRow('What you sell',d.offer)}${reviewRow('Ideal client',d.idealClient)}${reviewRow('Area',d.area)}
    ${reviewRow('Target industries',d.industries)}${reviewRow('Target business size',d.targetSize)}${reviewRow('Problems/opportunities',d.problems)}${reviewRow('Buying signals',d.signals)}
    ${reviewRow('Exclusions',d.exclusions)}${reviewRow('Minimum evidence',d.minEvidence)}${reviewRow('Custom instructions',d.customInstructions)}${reviewRow('Proof',d.proof)}
    ${!d.offer&&!d.idealClient&&!d.area?'<div style="color:var(--dim);font-size:12.5px;margin-bottom:8px">Nothing filled in yet — that\'s fine, you can finish this anytime from the Client Hunter page.</div>':''}
    <div style="display:flex;gap:10px;margin-top:10px">
      <button class="btn ghost" data-action="ob-back">Back</button>
      <button class="btn" data-action="ob-finish">Save &amp; finish</button>
    </div>
  </div>`;
}

export function renderOnboarding(){
  const steps=[stepWelcome,stepTemplate,stepCore,stepSignals,stepReview];
  const n=steps.length;
  $('#v-onboarding').innerHTML=`<div class="viewhead"><div><div class="t">Get started</div><div class="s">Step ${O.step+1} of ${n}</div></div></div>
    ${(steps[O.step]||steps[0])()}`;
}

delegate($('#v-onboarding'),{
  'ob-next':()=>onboardingNext(),
  'ob-back':()=>onboardingBack(),
  'ob-skip':()=>onboardingSkip(),
  'ob-pick':({id})=>pickTemplate(id),
  'ob-finish':()=>finishOnboarding(),
  'ob-save-exit':()=>saveAndExit(),
});
