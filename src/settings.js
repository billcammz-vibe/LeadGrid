// Settings view: the user's own service packages (name + price) and the stage probabilities behind
// the weighted pipeline. Stored in workspace_settings (one owner-scoped row). Nothing here is a
// guess about the user's business: the probabilities start at plain defaults that are shown and
// labelled as such, and the dashboard says it is using them.
import {$,esc,escAttr,jsArg,money} from './helpers.js';
import {SETTINGS,DEFAULT_STAGE_PROB,PROB_STAGES,stageOf} from './state.js';
import {sb,dbError} from './sb.js';

let draft=null; // working copy while the settings form is open

const newId=()=>'p_'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
const cleanPrice=v=>{const n=Number(String(v).replace(/[$,\s]/g,''));return Number.isFinite(n)&&n>=0?Math.round(n*100)/100:null;};
const cleanProb=v=>{const n=Number(v);return Number.isFinite(n)?Math.max(0,Math.min(100,Math.round(n))):null;};

export async function loadSettings(){
  try{
    const {data,error}=await sb.from('workspace_settings').select('packages,stage_probabilities').eq('id','default').maybeSingle();
    if(error)throw error;
    if(data){
      SETTINGS.packages=(Array.isArray(data.packages)?data.packages:[]).filter(p=>p&&p.name&&cleanPrice(p.price)!=null)
        .map(p=>({id:String(p.id||newId()),name:String(p.name),price:cleanPrice(p.price)}));
      const sp=data.stage_probabilities||{};
      PROB_STAGES.forEach(s=>{const n=cleanProb(sp[s]);SETTINGS.stageProb[s]=n==null?DEFAULT_STAGE_PROB[s]:n;});
    }
  }catch(err){
    // Table missing (migration not applied) or offline — the app still works with defaults and no packages.
    console.warn('[settings] could not load workspace settings:',err.message);
  }
}

// Weighted value of one open lead; unvalued leads contribute nothing (never a guess).
export const probOf=stage=>{const p=SETTINGS.stageProb[stage];return (p==null?DEFAULT_STAGE_PROB[stage]||0:p)/100;};

function readForm(){
  const d={packages:[],stageProb:{...SETTINGS.stageProb}};
  if(!draft)return d;
  document.querySelectorAll('#v-settings .pkgrow').forEach(row=>{
    d.packages.push({id:row.dataset.id,name:row.querySelector('.pkgname').value,price:row.querySelector('.pkgprice').value});
  });
  PROB_STAGES.forEach(s=>{const el=document.getElementById('prob-'+s);if(el)d.stageProb[s]=el.value;});
  return d;
}

export function renderSettings(){
  if(!draft)draft={packages:SETTINGS.packages.map(p=>({...p})),stageProb:{...SETTINGS.stageProb}};
  $('#v-settings').innerHTML=`
    <div class="viewhead"><div><div class="t">Settings</div><div class="s">Your own service packages and pipeline probabilities</div></div>
      <button class="btn" onclick="saveSettings()">Save settings</button></div>
    <div class="grid2">
      <div class="card"><h3>Service packages</h3>
        <div class="enrichnote" style="margin:0 0 12px">Pick one of these in a lead to set its deal value, or type a custom amount there. Price is in dollars.</div>
        <div id="pkglist">${draft.packages.length?draft.packages.map(p=>`
          <div class="pkgrow" data-id="${escAttr(p.id)}">
            <input class="emsubj pkgname" placeholder="Package name — e.g. Starter website" value="${escAttr(p.name)}">
            <input class="emsubj pkgprice" type="number" min="0" step="1" placeholder="Price" value="${escAttr(p.price)}">
            <button class="rowdel" title="Remove package" onclick="removePackage(${jsArg(p.id)})">✕</button>
          </div>`).join(''):'<div style="color:var(--dim);font-size:13px;margin-bottom:8px">No packages yet — add the services you sell.</div>'}</div>
        <button class="btn ghost" onclick="addPackage()">+ Add package</button>
      </div>
      <div class="card"><h3>Stage probabilities</h3>
        <div class="enrichnote" style="margin:0 0 12px">Chance (%) that a lead in each open stage becomes a win. The dashboard’s weighted pipeline is each valued lead’s amount × this. The starting numbers are plain defaults — set them to your real close rates.</div>
        ${PROB_STAGES.map(s=>`<div class="probrow"><label for="prob-${s}">${esc(stageOf(s).name)}</label><span><input id="prob-${s}" class="emsubj" type="number" min="0" max="100" step="1" value="${escAttr(draft.stageProb[s])}"> %</span></div>`).join('')}
      </div>
    </div>
    <div id="settings-msg" class="enrichnote"></div>`;
}

export function addPackage(){draft=readForm();draft.packages.push({id:newId(),name:'',price:''});renderSettings();}
export function removePackage(id){draft=readForm();draft.packages=draft.packages.filter(p=>p.id!==id);renderSettings();}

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
  const {error}=await sb.from('workspace_settings').upsert({id:'default',packages,stage_probabilities:stageProb,updated_at:new Date().toISOString()});
  if(error){dbError('Could not save settings — '+error.message+' (has the deal_values migration been applied?)');say('Not saved — '+error.message,true);return;}
  SETTINGS.packages=packages; Object.assign(SETTINGS.stageProb,stageProb);
  draft=null; renderSettings();
  const m=$('#settings-msg'); if(m)m.innerHTML=`<span style="color:var(--won)">Saved ✓ — ${packages.length} package${packages.length===1?'':'s'}.</span>`;
}
export const packageLabel=p=>`${p.name} — ${money(p.price)}`;
