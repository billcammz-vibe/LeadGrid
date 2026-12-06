// Claude spend, as ESTIMATED by the server from its price table (server/usage.js — prices change, so
// treat every figure as an estimate, not a bill). Read straight from Supabase under your own RLS.
import {$,esc} from './helpers.js';
import {sb} from './sb.js';

// "$0.42"; sub-cent amounts say so instead of showing a misleading "$0.00".
export function usd(c){
  const n=Number(c);
  if(!Number.isFinite(n)||n<=0)return '$0.00';
  return n<0.01?'<$0.01':'$'+n.toFixed(2);
}

export const ROUTE_LABEL={hunt:'Client Hunter','generate-email':'Email drafts','summarize-reviews':'Review summaries',assistant:'Grid Assistant'};

// Start of today / this week (Monday) / this month, in the browser's local time.
export function periodStarts(now=new Date()){
  const day=new Date(now.getFullYear(),now.getMonth(),now.getDate());
  const week=new Date(day); week.setDate(day.getDate()-((day.getDay()+6)%7));
  const month=new Date(now.getFullYear(),now.getMonth(),1);
  return {today:day,week,month};
}

// Merges the three per-route results into rows [{route,today,week,month}] + totals.
export function buildSpend(byPeriod){
  const routes=new Map(); let unpriced=0;
  const tot={today:0,week:0,month:0};
  for(const p of ['today','week','month']){
    for(const r of byPeriod[p]||[]){
      const row=routes.get(r.route)||{route:r.route,today:0,week:0,month:0};
      row[p]=Number(r.cost)||0; tot[p]+=row[p];
      if(p==='month')unpriced+=Number(r.unpriced)||0;
      routes.set(r.route,row);
    }
  }
  return {rows:[...routes.values()].sort((a,b)=>b.month-a.month),total:tot,unpriced};
}

let cache=null; // {at,data}
export async function loadSpend(force){
  if(!force&&cache&&Date.now()-cache.at<30000)return cache.data;
  const s=periodStarts();
  const out={};
  for(const p of ['today','week','month']){
    const {data,error}=await sb.rpc('usage_by_route',{p_since:s[p].toISOString()});
    if(error)throw new Error(error.message);
    out[p]=data||[];
  }
  cache={at:Date.now(),data:buildSpend(out)};
  return cache.data;
}

export function spendPanelHtml(){
  return `<div class="card" style="margin-top:16px" id="spendpanel"><h3>Claude spend <small style="color:var(--dim);font-weight:400">estimated</small></h3><div style="color:var(--dim);font-size:13px">Loading…</div></div>`;
}

export async function paintSpend(force){
  const el=$('#spendpanel'); if(!el)return;
  let d;
  try{ d=await loadSpend(force); }
  catch(e){ if($('#spendpanel'))$('#spendpanel').innerHTML=`<h3>Claude spend</h3><div style="color:var(--dim);font-size:13px">Couldn't load usage — ${esc(e.message)} (has the api_usage migration been applied?)</div>`; return; }
  const el2=$('#spendpanel'); if(!el2)return; // the view changed while loading
  const cell=v=>`<td style="text-align:right;padding:4px 0 4px 16px;font-variant-numeric:tabular-nums">${usd(v)}</td>`;
  el2.innerHTML=`<h3>Claude spend <small style="color:var(--dim);font-weight:400">estimated from list prices</small></h3>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="color:var(--dim);text-align:right"><th style="text-align:left;font-weight:500;padding:4px 0">Route</th><th style="padding:4px 0 4px 16px;font-weight:500">Today</th><th style="padding:4px 0 4px 16px;font-weight:500">This week</th><th style="padding:4px 0 4px 16px;font-weight:500">This month</th></tr></thead>
      <tbody>${d.rows.length?d.rows.map(r=>`<tr><td style="padding:4px 0">${esc(ROUTE_LABEL[r.route]||r.route)}</td>${cell(r.today)}${cell(r.week)}${cell(r.month)}</tr>`).join(''):'<tr><td colspan="4" style="padding:8px 0;color:var(--dim)">No Claude calls recorded yet this month.</td></tr>'}
      <tr style="border-top:1px solid var(--line,#26324a);font-weight:600"><td style="padding:6px 0 0">Total</td>${cell(d.total.today)}${cell(d.total.week)}${cell(d.total.month)}</tr></tbody>
    </table>
    ${d.unpriced?`<div style="color:var(--dim);font-size:12px;margin-top:8px">${d.unpriced} call${d.unpriced===1?'':'s'} this month used a model with no price on file and are not included.</div>`:''}`;
}
