// View router + the two bits of chrome that every view touches (CRM count badge, rep filter).
import {$,esc,escAttr} from './helpers.js';
import {state,LEADS,REPS} from './state.js';
import {renderDash} from './dashboard.js';
import {renderCRM} from './crm.js';
import {renderFinder} from './finder.js';
import {renderCal} from './calendar.js';
import {renderTasks,overdueTasks} from './tasks.js';
import {renderReps} from './reps.js';
import {renderHunter} from './hunter.js';
import {renderSettings} from './settings.js';
import {renderCompliance} from './compliance.js';
import {renderOnboarding} from './onboarding.js';

export function go(view){
  state.view=view;
  document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active',v.dataset.view===view));
  document.querySelectorAll('#nav a').forEach(a=>{const on=a.dataset.view===view;a.classList.toggle('active',on);if(on)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
  $('#crumb').textContent={dashboard:'Dashboard',crm:'CRM',finder:'Lead Finder',hunter:'Client Hunter',calendar:'Calendar',tasks:'Follow-ups',reps:'Sales Reps',compliance:'Compliance',settings:'Settings',onboarding:'Get started'}[view];
  render(view);
}
export function render(view){({dashboard:renderDash,crm:renderCRM,finder:renderFinder,hunter:renderHunter,calendar:renderCal,tasks:renderTasks,reps:renderReps,compliance:renderCompliance,settings:renderSettings,onboarding:renderOnboarding}[view])();updateBadges();}
export function updateBadges(){$('#nb-crm').textContent=LEADS.length;$('#nb-tasks').textContent=overdueTasks().length;}

export function renderRepFilter(){
  const sel=$('#repfilter'), keep=sel.value;
  sel.innerHTML='<option value="all">All reps</option>'+REPS.map(r=>`<option value="${escAttr(r.id)}">${esc(r.name)}</option>`).join('');
  sel.value=REPS.some(r=>r.id===keep)?keep:'all';
  if(sel.value!==keep){state.rep=sel.value;}
}
