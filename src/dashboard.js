// Dashboard view: KPIs, funnel, and a recent-activity feed off the real lead_history log.
import {$,visibleLeads,leadById,timeAgo,money,isValued,cap,esc,escAttr} from './helpers.js';
import {STAGES,PROB_STAGES,HISTORY,currentUserName} from './state.js';
import {probOf} from './settings.js';
import {recentHistory,HISTORY_KINDS} from './history.js';
import {overdueTasks,openTaskForLead} from './tasks.js';
import {ic} from './icons.js';
import {spendPanelHtml,paintSpend} from './usage.js';
import {delegate} from './actions.js';
import {go} from './router.js';
import {openLead} from './drawer.js';
import {hasICP,icpSummary,icpReviewed,icpPromptDismissed,dismissICPPrompt} from './hunter.js';
import {startOnboarding} from './onboarding.js';
import {signalsCardHtml,newSignals,dismissSignal,convertSignalToTask} from './monitoring.js';
import {draftFromSignal} from './outreachDrafts.js';

const STALE_DAYS=14; // "no recent activity" — see attentionHtml()
// When this lead last had anything happen (history, or when it was added if it never has) — used
// only for "needs attention" visibility, not persisted anywhere.
function lastActivityAt(l){
  const rows=HISTORY.filter(h=>h.leadId===l.id);
  const latest=rows.reduce((max,h)=>h.at>max?h.at:max,l.createdAt?new Date(l.createdAt):new Date(0));
  return latest;
}
// "Which prospects need attention" — overdue follow-ups, high-scoring open leads nobody has a next
// step for, and open leads with no activity in a while. Read-only, computed from data already
// loaded (TASKS/LEADS/HISTORY) — no extra query, same numbers the Grid Assistant's get_attention
// tool would report server-side.
function attentionHtml(){
  const open=visibleLeads().filter(l=>!['won','lost'].includes(l.stage));
  const overdue=overdueTasks().filter(t=>leadById(t.leadId));
  const highNoAction=open.filter(l=>{
    const s=l.opportunityScore!=null?l.opportunityScore:l.score;
    return s!=null&&s>=70&&!l.nextAction&&!openTaskForLead(l.id);
  });
  const staleCutoff=Date.now()-STALE_DAYS*86400000;
  const stale=open.filter(l=>lastActivityAt(l).getTime()<staleCutoff);
  const row=(l,note,color)=>`<div class="fitem" tabindex="0" data-action="open-lead" data-id="${escAttr(l.id)}" style="cursor:pointer"><span class="dot" style="background:${color}"></span><div class="tx"><b>${esc(l.name)}</b> — ${note}</div></div>`;
  const sections=[
    overdue.length?{t:`${overdue.length} overdue follow-up${overdue.length===1?'':'s'}`,rows:overdue.slice(0,5).map(t=>row(leadById(t.leadId),esc(t.title),'#F87171'))}:null,
    highNoAction.length?{t:`${highNoAction.length} high-scoring lead${highNoAction.length===1?'':'s'} with no next step`,rows:highNoAction.slice(0,5).map(l=>row(l,'opportunity score '+(l.opportunityScore!=null?l.opportunityScore:l.score),'#F5A524'))}:null,
    stale.length?{t:`${stale.length} open lead${stale.length===1?'':'s'} with no activity in ${STALE_DAYS}+ days`,rows:stale.slice(0,5).map(l=>row(l,'last activity '+timeAgo(lastActivityAt(l)),'#7C8AA0'))}:null,
  ].filter(Boolean);
  if(!sections.length)return '<div style="color:var(--dim);font-size:13px">Nothing needs attention right now.</div>';
  return sections.map(s=>`<div style="margin-bottom:14px"><div style="font-size:12px;font-weight:600;color:var(--muted);margin-bottom:6px">${esc(s.t)}</div><div class="feed">${s.rows.join('')}</div></div>`).join('');
}

// Phase 5: a compact, read-only view of the active ICP (see src/hunter.js's DEFAULT_BRIEF) — edit
// happens in the Client Hunter view or the guided onboarding wizard, never duplicated here.
function icpCardHtml(){
  if(!hasICP())return `<div style="color:var(--muted);font-size:13px">You haven't set up your ideal customer profile yet — this sharpens what the Client Hunter and Lead Finder look for.</div>
    <button class="btn ghost" style="margin-top:10px" data-action="go-onboarding">${ic('search')} Set it up</button>`;
  // A legacy brief (filled in before the guided wizard existed, or never reviewed through it) gets
  // a one-time, dismissible nudge — never a blocking redirect, and it never reappears once dismissed.
  const reviewPrompt=(!icpReviewed()&&!icpPromptDismissed())
    ?`<div class="enrichnote" style="margin-top:10px">This profile hasn't been reviewed with the guided setup yet. <span class="link" data-action="go-onboarding">Review now</span> · <span class="link" data-action="dismiss-icp-prompt">Dismiss</span></div>`
    :'';
  return `<div style="color:var(--text);font-size:13.5px;line-height:1.6">${esc(icpSummary())}</div>
    <button class="btn ghost" style="margin-top:10px" data-action="go" data-id="hunter">Edit</button>${reviewPrompt}`;
}

export function renderDash(){
  const ls=visibleLeads();
  const open=ls.filter(l=>!['won','lost'].includes(l.stage));
  // Only leads with a value you entered count toward money totals; the rest are reported as "unvalued".
  const openValued=open.filter(isValued), openUnvalued=open.length-openValued.length;
  const pipeVal=openValued.reduce((s,l)=>s+Number(l.value),0);
  const weighted=openValued.reduce((s,l)=>PROB_STAGES.includes(l.stage)?s+Number(l.value)*probOf(l.stage):s,0);
  const won=ls.filter(l=>l.stage==='won');
  const wonValued=won.filter(isValued), wonUnvalued=won.length-wonValued.length;
  const wonVal=wonValued.reduce((s,l)=>s+Number(l.value),0);
  const closed=ls.filter(l=>['won','lost'].includes(l.stage)).length;
  const conv=closed?Math.round(won.length/closed*100):0;
  const noWww=ls.filter(l=>(l.gaps||[]).some(g=>g.type==='unanswered')).length;

  const counts=STAGES.map(s=>({s,n:ls.filter(l=>l.stage===s.id).length}));
  const maxc=Math.max(...counts.map(c=>c.n),1);

  // Recent activity straight off the lead_history log.
  const feed=recentHistory(8).map(h=>{
    const l=leadById(h.leadId), k=HISTORY_KINDS[h.kind]||{color:'#7C8AA0'};
    return {t:`<b>${l?esc(l.name):'A lead'}</b> — ${esc(h.body)}`,c:k.color,ago:timeAgo(h.at)};
  });

  $('#v-dashboard').innerHTML=`
    <div class="viewhead"><div><div class="t">Good morning, ${esc(cap(currentUserName))}</div><div class="s">${open.length} open leads · ${money(pipeVal)} across ${openValued.length} valued${openUnvalued?` · ${openUnvalued} unvalued`:''}</div></div>
    <button class="btn" data-action="go" data-id="finder">${ic('plus','#fff')} Find new leads</button></div>
    <div class="kpis">
      <div class="kpi"><div class="lab">Open pipeline (valued)</div><div class="val">${money(pipeVal)}</div><div class="delta">${openUnvalued?`${openUnvalued} unvalued lead${openUnvalued===1?'':'s'} not counted`:'all open leads valued'}</div></div>
      <div class="kpi"><div class="lab">Weighted pipeline</div><div class="val">${money(Math.round(weighted))}</div><div class="delta">${PROB_STAGES.map(s=>probOf(s)*100).map(p=>Math.round(p)+'%').join(' / ')} · <a class="tlink" data-action="go" data-id="settings" style="cursor:pointer">set odds</a></div></div>
      <div class="kpi"><div class="lab">Won (all time)</div><div class="val">${money(wonVal)} <small>/ ${won.length} deal${won.length===1?'':'s'}</small></div>${wonUnvalued?`<div class="delta">${wonUnvalued} won deal${wonUnvalued===1?'':'s'} unvalued</div>`:''}</div>
      <div class="kpi"><div class="lab">Win rate</div><div class="val">${conv}%</div><div class="delta ${conv>=50?'up':'down'}">${conv>=50?'▲ healthy':'▼ needs work'}</div></div>
      <div class="kpi"><div class="lab">Unanswered-complaint leads</div><div class="val">${noWww}</div><div class="delta up">high-intent</div></div>
    </div>
    <div class="grid2">
      <div class="card"><h3>Pipeline by stage <span class="link" data-action="go" data-id="crm">Open CRM →</span></h3>
        <div class="funnel">${counts.map(c=>`<div class="fstage"><span class="nm">${c.s.name}</span><div class="bar"><div class="fill" style="width:${c.n/maxc*100}%;background:${c.s.color}"></div></div><span class="n">${c.n}</span></div>`).join('')}</div>
      </div>
      <div class="card"><h3>Recent activity</h3>
        <div class="feed">${feed.length?feed.map(f=>`<div class="fitem"><span class="dot" style="background:${f.c}"></span><div class="tx">${f.t}<div><time>${f.ago}</time></div></div></div>`).join(''):'<div style="color:var(--dim);font-size:13px">No activity yet.</div>'}</div>
      </div>
    </div>
    <div class="card" style="margin-top:16px"><h3>Needs attention</h3>${attentionHtml()}</div>
    <div class="card" style="margin-top:16px"><h3>New opportunity signals ${newSignals().length?`<span class="hotchip">${newSignals().length}</span>`:''}</h3>${signalsCardHtml()}</div>
    <div class="card" style="margin-top:16px"><h3>Your targeting</h3>${icpCardHtml()}</div>
    ${spendPanelHtml()}`;
  paintSpend();
}

delegate($('#v-dashboard'),{'go':({id})=>go(id),'open-lead':({id})=>openLead(id),'go-onboarding':()=>startOnboarding(),
  'dismiss-icp-prompt':()=>{dismissICPPrompt();renderDash();},
  'signal-dismiss':({id})=>dismissSignal(id),'signal-convert':({id})=>convertSignalToTask(id),'signal-outreach':({id})=>draftFromSignal(id)});
