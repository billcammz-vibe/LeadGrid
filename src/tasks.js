// Follow-ups (the `tasks` table) — Phase 4. A dedicated table rather than overloading `events`
// (fixed-time meetings on the weekly calendar) or `leads.next_action`/`next_action_at` (a single
// freeform text field + date, no status); see the migration's own header for why. This module owns
// the client<->DB mapping and every mutation, the same optimistic-write-then-persist shape as
// src/data.js: update the array and re-render now, write to Supabase in the background, and roll
// back + toast if the write fails.
import {$,leadById,esc,escAttr,timeAgo} from './helpers.js';
import {TASKS,LEADS,state,tasksTab,setTasksTab} from './state.js';
import {sb,dbError} from './sb.js';
import {addHistory,removeHistoryRow} from './history.js';
import {ic} from './icons.js';
import {delegate} from './actions.js';
import {updateBadges,render} from './router.js';
import {openLead} from './drawer.js';

export function dbTaskToClient(r){
  return{id:r.id,leadId:r.lead_id,title:r.title,description:r.description||'',
    dueAt:new Date(r.due_at),status:r.status,completedAt:r.completed_at?new Date(r.completed_at):null,
    createdAt:r.created_at?new Date(r.created_at):null};
}
function clientTaskToDb(t){
  return{lead_id:t.leadId,title:t.title,description:t.description||null,
    due_at:t.dueAt.toISOString(),status:t.status,completed_at:t.completedAt?t.completedAt.toISOString():null};
}

const isOverdue=t=>t.status==='open'&&t.dueAt.getTime()<Date.now();
export const tasksForLead=leadId=>TASKS.filter(t=>t.leadId===leadId).sort((a,b)=>a.dueAt-b.dueAt);
export const overdueTasks=()=>TASKS.filter(isOverdue).sort((a,b)=>a.dueAt-b.dueAt);
export const upcomingTasks=()=>TASKS.filter(t=>t.status==='open'&&!isOverdue(t)).sort((a,b)=>a.dueAt-b.dueAt);
export const completedTasks=()=>TASKS.filter(t=>t.status!=='open').sort((a,b)=>(b.completedAt||b.dueAt)-(a.completedAt||a.dueAt));
export const openTaskForLead=leadId=>TASKS.find(t=>t.leadId===leadId&&t.status==='open');

function rollback(msg,error,undo,leadId){
  dbError(msg+' — '+error.message+' (the change was undone)');
  try{undo();}finally{
    updateBadges();render(state.view);
    if(leadId&&document.querySelector('#drawer.open'))openLead(leadId);
  }
}

// Optimistic create: a temp id renders immediately; the DB assigns the real uuid once it lands.
export function createTask({leadId,title,description,dueAt}){
  const l=leadById(leadId);
  if(!l)return;
  title=String(title||'').trim().slice(0,200);
  if(!title){dbError('A follow-up needs a title.');return;}
  if(!(dueAt instanceof Date)||isNaN(dueAt)){dbError('A follow-up needs a valid due date.');return;}
  const t={id:'t_'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),leadId,title,
    description:String(description||'').trim().slice(0,2000),dueAt,status:'open',completedAt:null};
  TASKS.push(t);
  const hist=addHistory(leadId,'follow_up','Follow-up scheduled: '+title+' ('+t.dueAt.toLocaleDateString()+')',{});
  render(state.view);
  sb.from('tasks').insert(clientTaskToDb(t)).select().single().then(({data,error})=>{
    if(error){
      const i=TASKS.indexOf(t); if(i>=0)TASKS.splice(i,1);
      rollback('Failed to save follow-up',error,()=>{removeHistoryRow(hist);},leadId);
      return;
    }
    t.id=data.id; // swap the temp client-side id for the real DB-generated uuid
  });
}
function setTaskStatus(id,status){
  const t=TASKS.find(x=>x.id===id); if(!t||t.status!==status&&t.status!=='open')return;
  const prevStatus=t.status,prevCompletedAt=t.completedAt;
  t.status=status; t.completedAt=new Date();
  const label=status==='done'?'Follow-up completed: ':'Follow-up cancelled: ';
  const hist=addHistory(t.leadId,'follow_up',label+t.title,{});
  render(state.view);
  sb.from('tasks').update({status:t.status,completed_at:t.completedAt.toISOString()}).eq('id',id)
    .then(({error})=>{
      if(error)rollback('Failed to save follow-up',error,()=>{t.status=prevStatus;t.completedAt=prevCompletedAt;removeHistoryRow(hist);},t.leadId);
    });
}
export const completeTask=id=>setTaskStatus(id,'done');
export const cancelTask=id=>setTaskStatus(id,'cancelled');
export function rescheduleTask(id,newDueAt){
  const t=TASKS.find(x=>x.id===id); if(!t||t.status!=='open')return;
  if(!(newDueAt instanceof Date)||isNaN(newDueAt)){dbError('Pick a valid date.');return;}
  const prev=t.dueAt;
  t.dueAt=newDueAt;
  const hist=addHistory(t.leadId,'follow_up','Follow-up rescheduled: '+t.title+' → '+t.dueAt.toLocaleDateString(),{});
  render(state.view);
  sb.from('tasks').update({due_at:t.dueAt.toISOString()}).eq('id',id)
    .then(({error})=>{if(error)rollback('Failed to reschedule follow-up',error,()=>{t.dueAt=prev;removeHistoryRow(hist);},t.leadId);});
}

/* ---- "New follow-up" modal (also used by the drawer's own follow-up button) ---- */
let _modalLeadId=null;
export function openTaskModal(leadId){
  const l=leadById(leadId); if(!l)return;
  _modalLeadId=leadId;
  $('#taskLeadPickWrap').style.display='none';
  $('#taskModalFor').textContent='For '+l.name;
  $('#taskTitle').value=''; $('#taskDesc').value='';
  const d=new Date(Date.now()+86400000); // default: tomorrow
  $('#taskDue').value=d.toISOString().slice(0,10);
  $('#taskTime').value='';
  $('#taskModalError').style.display='none';
  $('#taskModal').classList.add('open');
  $('#taskTitle').focus();
}
export function closeTaskModal(){$('#taskModal').classList.remove('open');_modalLeadId=null;}
export function saveTaskModal(){
  const err=$('#taskModalError');
  const title=$('#taskTitle').value.trim(), desc=$('#taskDesc').value.trim();
  const dateStr=$('#taskDue').value, timeStr=$('#taskTime').value;
  if(!title||!dateStr){err.textContent='Give it a title and a due date.';err.style.display='block';return;}
  const[y,m,d]=dateStr.split('-').map(Number);
  const[hh,mm]=timeStr?timeStr.split(':').map(Number):[9,0];
  const dueAt=new Date(y,m-1,d,hh||0,mm||0,0,0);
  createTask({leadId:_modalLeadId,title,description:desc,dueAt});
  closeTaskModal();
}

/* ---- Follow-ups view ---- */
function taskRow(t,{showStatus}={}){
  const l=leadById(t.leadId);
  if(!l)return '';
  const overdue=isOverdue(t);
  const dueLabel=overdue
    ?`<span style="color:#F87171;font-weight:600">Overdue — ${esc(t.dueAt.toLocaleDateString())}</span>`
    :t.status==='open'?esc(t.dueAt.toLocaleDateString())+' '+esc(t.dueAt.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}))
    :(t.status==='done'?'Completed ':'Cancelled ')+esc(timeAgo(t.completedAt));
  const acts=t.status==='open'
    ?`<button class="btn ghost" style="padding:5px 10px;font-size:12px" data-action="task-complete" data-id="${escAttr(t.id)}">${ic('check','',13)} Done</button>
      <input type="date" class="emsubj" style="width:120px;margin:0;padding:5px 8px;font-size:12px" data-on-change="task-reschedule" data-id="${escAttr(t.id)}" value="${escAttr(t.dueAt.toISOString().slice(0,10))}">
      <button class="btn ghost" style="padding:5px 10px;font-size:12px;color:#F87171" data-action="task-cancel" data-id="${escAttr(t.id)}">Cancel</button>`
    :'';
  return `<div class="taskrow">
    <div class="taskmain">
      <b data-action="open-lead" data-id="${escAttr(l.id)}" style="cursor:pointer">${esc(t.title)}</b>
      <div class="taskmeta">${esc(l.name)} · ${dueLabel}${showStatus&&t.status!=='open'?' · <span style="text-transform:capitalize">'+esc(t.status)+'</span>':''}</div>
      ${t.description?`<div class="taskdesc">${esc(t.description)}</div>`:''}
    </div>
    <div class="taskacts">${acts}</div>
  </div>`;
}
export function renderTasks(){
  const tabs=[['overdue','Overdue',overdueTasks()],['upcoming','Upcoming',upcomingTasks()],['completed','Completed',completedTasks()]];
  const active=tabs.find(([id])=>id===tasksTab)||tabs[0];
  const openLeadsForPicker=LEADS.filter(l=>!['won','lost'].includes(l.stage));
  $('#v-tasks').innerHTML=`<div class="viewhead"><div><div class="t">Follow-ups</div><div class="s">${overdueTasks().length} overdue · ${upcomingTasks().length} upcoming</div></div>
    <button class="btn" data-action="new-task"${openLeadsForPicker.length?'':' disabled style="opacity:.5;cursor:not-allowed"'}>${ic('plus','#fff')} New follow-up</button></div>
    <div class="toolbar"><div class="seg">${tabs.map(([id,label,list])=>`<button class="${tasksTab===id?'on':''}" data-action="tasks-tab" data-id="${id}">${label} (${list.length})</button>`).join('')}</div></div>
    <div class="tasklist">${active[2].length?active[2].map(t=>taskRow(t,{showStatus:active[0]==='completed'})).join(''):`<div style="color:var(--dim);font-size:13px;padding:20px 4px">No ${active[1].toLowerCase()} follow-ups.</div>`}</div>`;
}
export function openNewTaskFromView(){
  const openLeadsForPicker=LEADS.filter(l=>!['won','lost'].includes(l.stage));
  if(!openLeadsForPicker.length){dbError('Add a lead before scheduling a follow-up.');return;}
  $('#taskLeadPick').innerHTML=openLeadsForPicker.map(l=>`<option value="${escAttr(l.id)}">${esc(l.name)}</option>`).join('');
  openTaskModal(openLeadsForPicker[0].id);
  $('#taskLeadPickWrap').style.display=''; // openTaskModal hides it by default; this is the picker entry point
  $('#taskLeadPick').value=openLeadsForPicker[0].id;
}

delegate($('#v-tasks'),{
  'tasks-tab':({id})=>{setTasksTab(id);renderTasks();},
  'new-task':()=>openNewTaskFromView(),
  'task-complete':({id})=>completeTask(id),
  'task-cancel':({id})=>cancelTask(id),
  'open-lead':({id})=>openLead(id),
});
delegate($('#v-tasks'),{'task-reschedule':({id,el})=>{const[y,m,d]=el.value.split('-').map(Number);rescheduleTask(id,new Date(y,m-1,d,9,0,0,0));}},'change','on-change');

delegate($('#taskModal'),{
  'close-task':()=>closeTaskModal(),
  'save-task':()=>saveTaskModal(),
});
delegate($('#taskModal'),{'task-lead-pick':({el})=>{_modalLeadId=el.value;}},'change','on-change');
