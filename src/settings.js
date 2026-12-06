// Settings view: everything that used to be baked into the source, now yours to edit and stored in
// workspace_settings (one owner-scoped row): service packages, stage probabilities, the Lead Finder's
// business types and area suggestions, and gap severity weights. Nothing here is a guess about the
// user's business: each list starts from the plain defaults it always had and says so.
import {$,esc,escAttr,money} from './helpers.js';
import {SETTINGS,DEFAULT_STAGE_PROB,PROB_STAGES,DEFAULT_SEARCH_TYPES,DEFAULT_AREA_SUGGESTIONS,DEFAULT_GAP_WEIGHTS,GAP_TYPES,stageOf} from './state.js';
import {sb,dbError} from './sb.js';
import {delegate} from './actions.js';

let draft=null; // working copy while the settings form is open

const newId=()=>'p_'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
const cleanPrice=v=>{const n=Number(String(v).replace(/[$,\s]/g,''));return Number.isFinite(n)&&n>=0?Math.round(n*100)/100:null;};
const cleanProb=v=>{const n=Number(v);return Number.isFinite(n)?Math.max(0,Math.min(100,Math.round(n))):null;};
const cleanUnit=v=>{if(v===''||v==null)return null;const n=Number(v);return Number.isFinite(n)&&n>=0&&n<=1?Math.round(n*1000)/1000:null;};
const MAX_SEARCH_TYPES=40, MAX_AREAS=100;

// Gap types that have a severity weight: everything except 'hunter' (its severity comes from the judges' scores).
const WEIGHT_TYPES=GAP_TYPES.filter(g=>g.type!=='hunter');

// Defensive parsing of what's stored, falling back to the starting values for anything malformed.
function parseSearchTypes(v){
  const out=(Array.isArray(v)?v:[]).filter(t=>t&&typeof t.cat==='string'&&typeof t.term==='string'&&t.cat.trim()&&t.term.trim())
    .map(t=>({cat:t.cat.trim().slice(0,40),term:t.term.trim().slice(0,80)}));
  return out.length?out:DEFAULT_SEARCH_TYPES.map(t=>({...t}));
}
function parseAreas(v){
  if(!Array.isArray(v))return [...DEFAULT_AREA_SUGGESTIONS];
  return v.filter(a=>typeof a==='string'&&a.trim()).map(a=>a.trim().slice(0,80));
}
function parseWeights(v){
  const out={weights:{...DEFAULT_GAP_WEIGHTS.weights},unansweredStep:DEFAULT_GAP_WEIGHTS.unansweredStep};
  if(v&&typeof v==='object'){
    const w=v.weights||{};
    Object.keys(out.weights).forEach(k=>{const n=cleanUnit(w[k]);if(n!=null)out.weights[k]=n;});
    const st=cleanUnit(v.unanswered_step);if(st!=null)out.unansweredStep=st;
  }
  return out;
}

export async function loadSettings(){
  try{
    const {data,error}=await sb.from('workspace_settings').select('packages,stage_probabilities,search_types,area_suggestions,gap_weights').eq('id','default').maybeSingle();
    if(error)throw error;
    if(data){
      SETTINGS.packages=(Array.isArray(data.packages)?data.packages:[]).filter(p=>p&&p.name&&cleanPrice(p.price)!=null)
        .map(p=>({id:String(p.id||newId()),name:String(p.name),price:cleanPrice(p.price)}));
      const sp=data.stage_probabilities||{};
      PROB_STAGES.forEach(s=>{const n=cleanProb(sp[s]);SETTINGS.stageProb[s]=n==null?DEFAULT_STAGE_PROB[s]:n;});
      SETTINGS.searchTypes=parseSearchTypes(data.search_types);
      SETTINGS.areas=parseAreas(data.area_suggestions);
      SETTINGS.gapWeights=parseWeights(data.gap_weights);
    }
  }catch(err){
    // Table/columns missing (migration not applied) or offline — the app still works with the starting values.
    console.warn('[settings] could not load workspace settings:',err.message);
  }
}

// Weighted value of one open lead; unvalued leads contribute nothing (never a guess).
export const probOf=stage=>{const p=SETTINGS.stageProb[stage];return (p==null?DEFAULT_STAGE_PROB[stage]||0:p)/100;};

const snapshot=()=>({
  packages:SETTINGS.packages.map(p=>({...p})),
  stageProb:{...SETTINGS.stageProb},
  searchTypes:SETTINGS.searchTypes.map(t=>({...t})),
  areasText:SETTINGS.areas.join('\n'),
  weights:{...SETTINGS.gapWeights.weights},
  step:SETTINGS.gapWeights.unansweredStep,
});

function readForm(){
  const d=draft?{...snapshot(),...draft}:snapshot();
  if(!draft)return d;
  d.packages=[];d.searchTypes=[];d.stageProb={...SETTINGS.stageProb};d.weights={...SETTINGS.gapWeights.weights};
  document.querySelectorAll('#v-settings .pkgrow').forEach(row=>{
    d.packages.push({id:row.dataset.id,name:row.querySelector('.pkgname').value,price:row.querySelector('.pkgprice').value});
  });
  document.querySelectorAll('#v-settings .strow').forEach(row=>{
    d.searchTypes.push({cat:row.querySelector('.stcat').value,term:row.querySelector('.stterm').value});
  });
  PROB_STAGES.forEach(s=>{const el=document.getElementById('prob-'+s);if(el)d.stageProb[s]=el.value;});
  const ar=document.getElementById('set-areas');if(ar)d.areasText=ar.value;
  WEIGHT_TYPES.forEach(g=>{const el=document.getElementById('gw-'+g.type);if(el)d.weights[g.type]=el.value;});
  const st=document.getElementById('gw-step');if(st)d.step=st.value;
  return d;
}

export function renderSettings(){
  if(!draft)draft=snapshot();
  $('#v-settings').innerHTML=`
    <div class="viewhead"><div><div class="t">Settings</div><div class="s">Your service packages, pipeline odds, Lead Finder searches and gap weights</div></div>
      <button class="btn" data-action="save-settings">Save settings</button></div>
    <div class="grid2">
      <div class="card"><h3>Service packages</h3>
        <div class="enrichnote" style="margin:0 0 12px">Pick one of these in a lead to set its deal value, or type a custom amount there. Price is in dollars.</div>
        <div id="pkglist">${draft.packages.length?draft.packages.map(p=>`
          <div class="pkgrow" data-id="${escAttr(p.id)}">
            <input class="emsubj pkgname" placeholder="Package name — e.g. Starter website" value="${escAttr(p.name)}">
            <input class="emsubj pkgprice" type="number" min="0" step="1" placeholder="Price" value="${escAttr(p.price)}">
            <button class="rowdel" title="Remove package" data-action="remove-package" data-id="${escAttr(p.id)}">✕</button>
          </div>`).join(''):'<div style="color:var(--dim);font-size:13px;margin-bottom:8px">No packages yet — add the services you sell.</div>'}</div>
        <button class="btn ghost" data-action="add-package">+ Add package</button>
      </div>
      <div class="card"><h3>Stage probabilities</h3>
        <div class="enrichnote" style="margin:0 0 12px">Chance (%) that a lead in each open stage becomes a win. The dashboard’s weighted pipeline is each valued lead’s amount × this. The starting numbers are plain defaults — set them to your real close rates.</div>
        ${PROB_STAGES.map(s=>`<div class="probrow"><label for="prob-${s}">${esc(stageOf(s).name)}</label><span><input id="prob-${s}" class="emsubj" type="number" min="0" max="100" step="1" value="${escAttr(draft.stageProb[s])}"> %</span></div>`).join('')}
      </div>
    </div>
    <div class="grid2" style="margin-top:16px">
      <div class="card"><h3>Lead Finder business types</h3>
        <div class="enrichnote" style="margin:0 0 12px">Searched when the Finder’s “Business type” box is empty. <b>Each row costs one Google Places search per run</b> — remove rows to cut cost, add rows to widen coverage. “Label” names the category; “Search for” is the Places query (“<i>term</i> in &lt;area&gt;”).</div>
        <div id="stlist">${draft.searchTypes.map((t,i)=>`
          <div class="strow">
            <input class="emsubj stcat" placeholder="Label — e.g. Dental" value="${escAttr(t.cat)}">
            <input class="emsubj stterm" placeholder="Search for — e.g. dentists" value="${escAttr(t.term)}">
            <button class="rowdel" title="Remove" data-action="remove-search-type" data-id="${i}">✕</button>
          </div>`).join('')}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn ghost" data-action="add-search-type">+ Add type</button><button class="btn ghost" data-action="reset-search-types">Reset to starting list</button></div>
      </div>
      <div class="card"><h3>Area suggestions</h3>
        <div class="enrichnote" style="margin:0 0 12px">The dropdown under the Finder’s Area box — one per line. It’s only a convenience: you can still type any area.</div>
        <textarea id="set-areas" class="emsubj" rows="12" style="width:100%;resize:vertical" placeholder="Mississauga, ON&#10;Toronto, ON">${esc(draft.areasText)}</textarea>
      </div>
    </div>
    <div class="card" style="margin-top:16px"><h3>Gap severity weights</h3>
      <div class="enrichnote" style="margin:0 0 12px">How serious each kind of gap is, from 0 to 1. Severity drives the lead score (× how much demand the business has). The Finder currently flags only <b>${esc((WEIGHT_TYPES[0]||{}).label||'unanswered complaints')}</b>: its severity is the base below plus the step for every extra complaint review, capped at 1. The others are <i>legacy</i> — they rank leads saved earlier and pick an email’s angle. New weights apply to leads found or scored from now on; saved leads keep the severity they were saved with.</div>
      ${WEIGHT_TYPES.map(g=>`<div class="probrow"><label for="gw-${g.type}">${esc(g.label)}${g.type==='unanswered'?'':' <span style="color:var(--dim)">(legacy)</span>'}</label><span><input id="gw-${g.type}" class="emsubj" type="number" min="0" max="1" step="0.01" value="${escAttr(draft.weights[g.type])}"></span></div>`).join('')}
      <div class="probrow"><label for="gw-step">Added per extra complaint review</label><span><input id="gw-step" class="emsubj" type="number" min="0" max="1" step="0.01" value="${escAttr(draft.step)}"></span></div>
    </div>
    <div id="settings-msg" class="enrichnote"></div>`;
}

export function addPackage(){draft=readForm();draft.packages.push({id:newId(),name:'',price:''});renderSettings();}
export function removePackage(id){draft=readForm();draft.packages=draft.packages.filter(p=>p.id!==id);renderSettings();}
export function addSearchType(){draft=readForm();draft.searchTypes.push({cat:'',term:''});renderSettings();}
export function removeSearchType(i){draft=readForm();draft.searchTypes.splice(i,1);renderSettings();}
export function resetSearchTypes(){draft=readForm();draft.searchTypes=DEFAULT_SEARCH_TYPES.map(t=>({...t}));renderSettings();}

export async function saveSettings(){
  const d=readForm(), msg=$('#settings-msg');
  const say=(t,bad)=>{if(msg)msg.innerHTML=`<span style="color:${bad?'#F87171':'var(--won)'}">${esc(t)}</span>`;};
  const packages=[];
  for(const p of d.packages){
    const name=String(p.name||'').trim(), price=cleanPrice(p.price);
    if(!name&&(p.price===''||p.price==null))continue;          // a blank row is just dropped
    if(!name){say('Every package needs a name.',true);return;}
    if(price==null){say(`“${name}” needs a price of 0 or more.`,true);return;}
    if(packages.some(q=>q.name.toLowerCase()===name.toLowerCase())){say(`Two packages are named “${name}”.`,true);return;}
    packages.push({id:p.id,name:name.slice(0,80),price});
  }
  const stageProb={};
  for(const s of PROB_STAGES){
    const n=cleanProb(d.stageProb[s]);
    if(n==null||d.stageProb[s]===''){say(`Enter a probability from 0 to 100 for ${stageOf(s).name}.`,true);return;}
    stageProb[s]=n;
  }
  const searchTypes=[];
  for(const t of d.searchTypes){
    const cat=String(t.cat||'').trim(), term=String(t.term||'').trim();
    if(!cat&&!term)continue;                                    // a blank row is just dropped
    if(!cat||!term){say('Every business type needs both a label and something to search for.',true);return;}
    if(searchTypes.some(q=>q.term.toLowerCase()===term.toLowerCase())){say(`“${term}” is listed twice.`,true);return;}
    searchTypes.push({cat:cat.slice(0,40),term:term.slice(0,80)});
  }
  if(!searchTypes.length){say('Keep at least one business type — the Finder needs something to search when the type box is empty.',true);return;}
  if(searchTypes.length>MAX_SEARCH_TYPES){say(`At most ${MAX_SEARCH_TYPES} business types (each is a paid search per run).`,true);return;}
  const areas=[...new Set(String(d.areasText||'').split('\n').map(a=>a.trim().slice(0,80)).filter(Boolean))];
  if(areas.length>MAX_AREAS){say(`At most ${MAX_AREAS} area suggestions.`,true);return;}
  const weights={};
  for(const g of WEIGHT_TYPES){
    const n=cleanUnit(d.weights[g.type]);
    if(n==null){say(`Enter a weight from 0 to 1 for “${g.label}”.`,true);return;}
    weights[g.type]=n;
  }
  const step=cleanUnit(d.step);
  if(step==null){say('Enter a step from 0 to 1 for extra complaint reviews.',true);return;}
  const {error}=await sb.from('workspace_settings').upsert({id:'default',packages,stage_probabilities:stageProb,
    search_types:searchTypes,area_suggestions:areas,gap_weights:{weights,unanswered_step:step},updated_at:new Date().toISOString()});
  if(error){dbError('Could not save settings — '+error.message+' (has the configurable_settings migration been applied?)');say('Not saved — '+error.message,true);return;}
  SETTINGS.packages=packages; Object.assign(SETTINGS.stageProb,stageProb);
  SETTINGS.searchTypes=searchTypes; SETTINGS.areas=areas;
  SETTINGS.gapWeights={weights:{...SETTINGS.gapWeights.weights,...weights},unansweredStep:step};
  draft=null; renderSettings();
  const m=$('#settings-msg'); if(m)m.innerHTML=`<span style="color:var(--won)">Saved ✓</span>`;
}
export const packageLabel=p=>`${p.name} — ${money(p.price)}`;

delegate($('#v-settings'),{
  'save-settings':()=>saveSettings(),
  'add-package':()=>addPackage(),
  'remove-package':({id})=>removePackage(id),
  'add-search-type':()=>addSearchType(),
  'remove-search-type':({id})=>removeSearchType(Number(id)),
  'reset-search-types':()=>resetSearchTypes(),
});
