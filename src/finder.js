// Lead Finder view: searches Google Places across every category for an area and flags businesses
// that have a phone number, plenty of reviews, and a review complaining nobody replied / answered /
// let them book — then adds them to the CRM. Also owns the low-level searchPlaces() and auditWebsite()
// proxy calls.
import {$,esc,escAttr,scorePill,opportunityLine,placeToBusiness,gapChips,MIN_REVIEWS} from './helpers.js';
import {ic} from './icons.js';
import {SETTINGS,GAP_TYPES,addedProspects,state,setLivePool,LEADS} from './state.js';
import {apiFetch,dbError} from './sb.js';
import {pickRepForNewLead,alreadyInCRM,saveNewLead} from './data.js';
import {updateBadges,go} from './router.js';
import {delegate} from './actions.js';
import {icp,hasICP,icpSummary} from './hunter.js';

/* ---- area autosuggest ---- */
// Custom-rendered area suggestions — a native <datalist> popup gets clipped by this app's
// scrollable/overflow-hidden ancestors in Chromium, so it can't fully open. This renders
// its own dropdown instead, fully under our control.
export function renderAreaSuggest(showAll){
  const el=$('#areaSuggest'), input=$('#farea'); if(!el||!input)return;
  const q=showAll?'':input.value.trim().toLowerCase();
  const matches=SETTINGS.areas.filter(a=>!q||a.toLowerCase().includes(q));
  if(!matches.length){el.classList.remove('open');el.innerHTML='';return;}
  el.innerHTML=matches.map(a=>`<button type="button" data-on-mousedown="pick-area" data-id="${escAttr(a)}">${esc(a)}</button>`).join('');
  el.classList.add('open');
}
export function pickArea(a){ $('#farea').value=a; hideAreaSuggest(); }
export function hideAreaSuggest(){ const el=$('#areaSuggest'); if(el){el.classList.remove('open');} }

// What the header says we're searching: the broad default set, or the one type typed in.
const catScopeLabel=()=>{
  const t=(($('#ftype')||{}).value||'').trim();
  return t||'any type of business';
};

// Deterministic, non-AI filter: drops a business whose name or category contains one of the
// user's ICP exclusion keywords (case-insensitive substring match). Exported so it can be tested
// without going through a live Places search. Normalized (lowercase, trimmed keywords) the same
// way server/hunter.js's excludedByICP() is — the two can't share code (browser vs. Node), so keep
// this one in step if the other ever changes. Applied before gaps/scoring, and `addFromFinder`
// only ever reads from the already-filtered result list, so an excluded business has no path into
// the CRM through the Finder either.
export function filterExcluded(list,exclusions){
  const kws=(exclusions||[]).map(k=>String(k||'').toLowerCase().trim()).filter(Boolean);
  if(!kws.length)return list;
  return list.filter(b=>{const hay=((b.name||'')+' '+(b.cat||'')).toLowerCase();return !kws.some(k=>hay.includes(k));});
}

function icpBannerHtml(){
  if(!hasICP())return `<div class="enrichnote" style="margin-bottom:12px">No targeting set up yet — <span class="link" data-action="open-hunter">set up your ideal customer profile</span> to sharpen these searches and exclude businesses you don't want.</div>`;
  return `<div class="enrichnote" style="margin-bottom:12px">Targeting: ${esc(icpSummary())} — <span class="link" data-action="open-hunter">edit</span></div>`;
}

export function renderFinder(){
  const defaultArea=icp().area||'Mississauga, ON';
  $('#v-finder').innerHTML=`<div class="viewhead"><div><div class="t">Lead Finder</div><div class="s">Searching <b>any type of business</b> (or one you type) via Google Places — keeps only businesses with a phone number, ${MIN_REVIEWS}+ reviews, and a review complaining of no reply, no answer, or no way to book</div></div></div>
    ${icpBannerHtml()}
    <div class="card" style="margin-bottom:16px">
      <div style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
        <div style="flex:1;min-width:220px" class="area-suggest-wrap"><div class="flbl">Area</div>
          <input id="farea" autocomplete="off" value="${escAttr(defaultArea)}" style="width:100%;background:var(--ink);border:1px solid var(--line);border-radius:9px;padding:10px 12px;color:var(--text)"
            data-on-input="area-input" data-on-focusin="area-focus" data-on-focusout="area-blur">
          <div id="areaSuggest" class="area-suggest"></div></div>
        <div style="flex:1;min-width:200px"><div class="flbl">Business type <span style="color:var(--dim)">(optional)</span></div>
          <input id="ftype" autocomplete="off" placeholder="Any — or e.g. car rental, florist" style="width:100%;background:var(--ink);border:1px solid var(--line);border-radius:9px;padding:10px 12px;color:var(--text)"
            data-on-keydown="type-enter"></div>
        <button class="btn" id="findbtn" data-action="run-finder">${ic('search','#fff')} Find leads</button>
      </div>
    </div>
    <div id="finderresults"><div class="empty">${ic('search','#5C6E8A',40)}<div>Enter an area and run a search.</div><div style="font-size:12px;margin-top:4px">Searches ${SETTINGS.searchTypes.length} common types of business — or just the one you type — and keeps only ones with a phone number, ${MIN_REVIEWS}+ reviews, and a review that complains customers got no reply, no answer, or couldn't book — scored by how many complaints × how much demand. Google shows at most 5 reviews per business, so some qualifying businesses will be missed.</div></div></div>`;
}

/* ---- Google Places API (New) — searchText, via our /api/places-search proxy ---- */
export async function searchPlaces(textQuery,near){
  const res=await apiFetch('/api/places-search',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({textQuery,near})
  });
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
  return data.places||[];
}

/* ---- website quality audit (PageSpeed Insights / Lighthouse), via our /api/site-audit proxy ---- */
export async function auditWebsite(url){
  const res=await apiFetch('/api/site-audit',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url})
  });
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(data.error||(res.status+' '+res.statusText));
  return data;
}
export async function runFinder(){
  const area=$('#farea').value.trim();
  const out=$('#finderresults'), btn=$('#findbtn');
  if(!area){
    out.innerHTML='<div class="empty">'+ic('search','#5C6E8A',34)+'<div>Enter an area to search.</div></div>';
    return;
  }
  btn.disabled=true; btn.style.opacity=.6;
  out.innerHTML='<div class="empty">'+ic('search','#5C6E8A',34)+`<div>Searching for ${esc(catScopeLabel())} in ${esc(area)}…</div></div>`;
  try{
    // A typed business type searches just that (any type Google knows); otherwise query every
    // type in SETTINGS.searchTypes in parallel. Each hit is labelled from its own Google Places types
    // (inferCategory), falling back to the label of whichever query found it.
    const typed=($('#ftype').value||'').trim();
    const queries=typed?[{cat:typed.charAt(0).toUpperCase()+typed.slice(1),term:typed}]:SETTINGS.searchTypes;
    const batches=await Promise.allSettled(queries.map(q=>searchPlaces(`${q.term} in ${area}`).then(places=>({cat:q.cat,places}))));
    const failed=batches.filter(b=>b.status==='rejected');
    if(failed.length===batches.length)throw failed[0].reason||new Error('Places API request failed');
    const seen=new Set();
    let res=[];
    batches.forEach(b=>{
      if(b.status!=='fulfilled')return;
      const {cat,places}=b.value;
      places.forEach(p=>{
        if(!p.id||seen.has(p.id)||addedProspects.has('g_'+p.id))return; // skip dupes + businesses already in the CRM
        seen.add(p.id);
        const biz=placeToBusiness(p,cat);
        if(biz.lat&&biz.lng)res.push(biz);
      });
    });
    res=filterExcluded(res,icp().exclusions); // ICP exclusions — deterministic, before anything is scored
    const scanned=res.length;
    res=res.filter(b=>b.gaps&&b.gaps.length); // only businesses with a phone, enough reviews and a complaint
    setLivePool(res);
    state.finderResults=res;
    state.finderArea=area;
    state.finderScanned=scanned;
    state.finderCat=''; state.finderGap=''; state.finderSort='score';
    renderFinderResults(res,area);
  }catch(err){
    out.innerHTML=`<div class="card" style="border-color:rgba(239,68,68,.4)"><b style="color:#F87171">Places API error</b><div style="color:var(--muted);font-size:13px;margin-top:6px">${esc(err.message)}</div><div style="color:var(--dim);font-size:12px;margin-top:8px">Check the key is valid, billing is enabled, and the <b>Places API (New)</b> is turned on. If you opened this file locally, the request still works — but some corporate networks block it.</div></div>`;
  }finally{btn.disabled=false; btn.style.opacity=1;}
}
export function setFinderCat(cat){ state.finderCat=cat; renderFinderResults(state.finderResults,state.finderArea); }
export function setFinderGap(gap){ state.finderGap=gap; renderFinderResults(state.finderResults,state.finderArea); }
export function setFinderSort(sort){ state.finderSort=sort; renderFinderResults(state.finderResults,state.finderArea); }

function renderFinderResults(res,area){
  const out=$('#finderresults');
  const scanned=state.finderScanned||0;
  if(!res.length){out.innerHTML='<div class="empty">'+ic('search','#5C6E8A',34)+`<div>Scanned ${scanned} businesses — none qualified (needs a phone number, ${MIN_REVIEWS}+ reviews, and a review complaining about no reply / couldn't book among the reviews Google returned).</div></div>`;return;}
  const cats=[...new Set(res.map(p=>p.cat))].sort();
  const gapCount=t=>res.filter(p=>p.gaps.some(g=>g.type===t)).length;
  const sort=state.finderSort||'score';
  let rows=res.slice();
  if(state.finderCat)rows=rows.filter(p=>p.cat===state.finderCat);
  if(state.finderGap)rows=rows.filter(p=>p.gaps.some(g=>g.type===state.finderGap));
  const scoreOf=p=>p.opportunityScore!=null?p.opportunityScore:p.score;
  rows.sort((a,b)=>sort==='rating'?(b.rating||0)-(a.rating||0):sort==='reviews'?(b.reviewCount||0)-(a.reviewCount||0):scoreOf(b)-scoreOf(a));
  const chip=(on,label,count,action,id)=>`<button class="chip ${on?'on':''}" data-action="${action}" data-id="${escAttr(id)}">${label} <span style="opacity:.6">${count}</span></button>`;
  out.innerHTML=`<div style="margin:6px 2px 12px;color:var(--muted);font-size:13px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">${res.length} flagged of ${scanned} scanned in ${esc(area||'your area')} <span class="pill" style="background:#22C55E1a;color:#22C55E"><span class="d" style="background:#22C55E"></span>live · Google Places</span></div>
    ${cats.length>1?`<div class="filterrow" style="margin-bottom:8px">${chip(!state.finderCat,'All types',res.length,"finder-cat",'')}${cats.map(c=>chip(c===state.finderCat,esc(c),res.filter(p=>p.cat===c).length,"finder-cat",c)).join('')}</div>`:''}
    <div class="filterrow" style="margin-bottom:12px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
      ${chip(!state.finderGap,'Any gap',res.length,"finder-gap",'')}${GAP_TYPES.filter(g=>gapCount(g.type)).map(g=>chip(g.type===state.finderGap,g.label,gapCount(g.type),"finder-gap",g.type)).join('')}
      <span style="flex:1"></span>
      <span style="font-size:12px;color:var(--dim)">Sort</span>
      <div class="seg">${[['score','Score'],['rating','Rating'],['reviews','Reviews']].map(([k,l])=>`<button class="${sort===k?'on':''}" data-action="finder-sort" data-id="${k}">${l}</button>`).join('')}</div>
    </div>
    <div class="tblwrap"><table class="tbl"><thead><tr><th>Business</th><th>Category</th><th>Phone</th><th>Rating</th><th>What reviewers say</th><th>Opportunity</th><th></th></tr></thead><tbody>
    ${rows.map(p=>{const i=res.indexOf(p);return `<tr><td><div class="biz"><b>${esc(p.name)}</b><small>${esc(p.city||'')} · ${esc(p.phone||'no phone')}</small></div></td>
      <td class="nowrap" style="font-size:12px;color:var(--muted)">${esc(p.cat)}</td>
      <td class="nowrap mono" style="font-size:12px"><a href="tel:${esc(p.phone).replace(/[^+\d]/g,'')}">${esc(p.phone)}</a></td>
      <td class="mono nowrap">★ ${esc(p.rating||'—')} · ${esc(p.reviewCount||0)}</td>
      <td>${gapChips(p)}${(p.reviews||[]).filter(r=>r.complaint).slice(0,2).map(r=>`<div class="fquote" title="${escAttr((r.author||'')+' · '+(r.time||''))}">“${esc(r.text.length>150?r.text.slice(0,149)+'…':r.text)}” <span>${'★'.repeat(Math.max(0,Math.min(5,Math.round(+r.rating||0))))}</span></div>`).join('')}</td>
      <td>${scorePill(scoreOf(p),opportunityLine(p.opportunity))}</td>
      <td><button class="btn ghost" id="add-${i}" data-action="add-finder" data-id="${i}" style="padding:6px 12px">${ic('plus')} Add</button></td></tr>`;}).join('')}
    </tbody></table></div>`;
}
export function addFromFinder(i){
  const p=state.finderResults[i];if(!p)return;
  const markAdded=()=>{const btn=$('#add-'+i);if(btn)btn.outerHTML='<span style="color:var(--won);font-size:12px;font-weight:600">✓ In CRM</span>';};
  if(alreadyInCRM(p.id)){markAdded();return;}
  const rep=pickRepForNewLead();
  if(!rep){dbError('Add a rep before adding leads to your CRM — see the Reps tab.');return;}
  addedProspects.add(p.id);
  const nl={...p,id:'l_'+p.id+'_'+Date.now(),sourceId:p.id,stage:'new',rep:rep.id};
  LEADS.push(nl);
  markAdded();
  updateBadges();
  saveNewLead(nl,p.id);
}

// Listeners on the view (it survives re-renders): clicks, plus the area box's input/focus/blur/keys.
delegate($('#v-finder'),{
  'run-finder':()=>runFinder(),
  'finder-cat':({id})=>setFinderCat(id),
  'finder-gap':({id})=>setFinderGap(id),
  'finder-sort':({id})=>setFinderSort(id),
  'add-finder':({id})=>addFromFinder(Number(id)),
  'open-hunter':()=>go('hunter'),
});
delegate($('#v-finder'),{'pick-area':({id,event})=>{event.preventDefault();pickArea(id);}},'mousedown','on-mousedown'); // keep focus in the box so blur doesn't hide the list first
delegate($('#v-finder'),{'area-input':()=>renderAreaSuggest()},'input','on-input');
delegate($('#v-finder'),{'area-focus':()=>renderAreaSuggest(true)},'focusin','on-focusin');
delegate($('#v-finder'),{'area-blur':()=>setTimeout(hideAreaSuggest,150)},'focusout','on-focusout');
delegate($('#v-finder'),{'type-enter':({event})=>{if(event.key==='Enter')runFinder();}},'keydown','on-keydown');
