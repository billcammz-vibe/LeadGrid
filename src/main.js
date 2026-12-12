// Entry point. Sets up the app-shell event listeners, icon placeholders, and the Supabase auth gate
// that boots the app. Events are delegated (see actions.js) — markup carries data-action attributes,
// not inline handlers, so nothing needs to be exposed on `window`.
import {initObservability,setObservedUser} from './observe.js';
import {$} from './helpers.js';
import {delegate} from './actions.js';
import {ic} from './icons.js';
import {state,LEADS,REPS,EVENTS,TASKS,setCurrentUserName} from './state.js';
import {sb} from './sb.js';
import {loadAllData} from './data.js';
import {go,render,renderRepFilter} from './router.js';
import {loadSettings} from './settings.js';
import {openLead} from './drawer.js';
import {openAI,closeAI,aiSend} from './assistant.js';
import {loadHunterBrief,hasICP} from './hunter.js';
import {loadCompliance} from './compliance.js';
import {DEMO} from './demo/flag.js';
import {mountDemoBanner} from './demo/banner.js';

initObservability(); // no-op unless VITE_SENTRY_DSN is set (and always a no-op in the demo build)
if(DEMO)mountDemoBanner();

/* ---- sidebar collapse (desktop) ---- */
// When collapsed, the sidebar shrinks to an icon-only rail; the label text is moved to each nav
// link's title so it still shows on hover. State persists in localStorage.
function applyNavCollapsed(collapsed){
  const app=document.getElementById('app'), btn=document.getElementById('navtoggle');
  app.classList.toggle('nav-collapsed',collapsed);
  if(btn)btn.title=collapsed?'Expand sidebar':'Collapse sidebar';
  document.querySelectorAll('#nav a[data-view], #nav a[data-action]').forEach(a=>{
    const label=a.querySelector('span:not(.badge)');
    if(label)a.title=collapsed?label.textContent:'';
  });
}
export function toggleNav(){
  const collapsed=!document.getElementById('app').classList.contains('nav-collapsed');
  localStorage.setItem('lg_nav_collapsed',collapsed?'1':'0');
  applyNavCollapsed(collapsed);
}
if(localStorage.getItem('lg_nav_collapsed')==='1')applyNavCollapsed(true);

export function logout(){sb.auth.signOut();}

/* ---- static wiring ---- */
// App-shell actions (login, nav, assistant panel) — one listener per event type on <body>. Each view
// registers its own delegates on its container (see actions.js); nothing is attached to window.
delegate(document.body,{
  'login':()=>doLogin(),
  'logout':()=>logout(),
  'toggle-nav':()=>toggleNav(),
  'open-ai':()=>openAI(),
  'close-ai':()=>closeAI(),
  'ai-send':()=>aiSend(),
  'ai-suggest':({id})=>aiSend(id),
  'reset-demo':()=>location.reload(),
});
delegate(document.body,{
  'login-email-enter':({event})=>{if(event.key==='Enter')$('#loginPassword').focus();},
  'login-password-enter':({event})=>{if(event.key==='Enter')doLogin();},
  'ai-enter':({event})=>{if(event.key==='Enter')aiSend();},
},'keydown','on-keydown');
document.querySelectorAll('#nav a[data-view]').forEach(a=>a.addEventListener('click',()=>go(a.dataset.view)));
// Sidebar links, table rows and cards are focusable (tabindex=0) but aren't <button>s, so Enter/Space
// must activate them the way a click does — otherwise keyboard users can't navigate or open a lead.
document.addEventListener('keydown',e=>{
  if(e.key!=='Enter'&&e.key!==' ')return;
  const t=e.target;
  if(t instanceof Element&&t.matches('a[data-view],tr[data-action],.kcard[data-action],.hrow[data-action]')){e.preventDefault();t.click();}
});
$('#repfilter').addEventListener('change',e=>{state.rep=e.target.value;render(state.view);});
$('#globalsearch').addEventListener('keydown',e=>{if(e.key==='Enter'){const q=e.target.value.toLowerCase();const hit=LEADS.find(l=>l.name.toLowerCase().includes(q));if(hit)openLead(hit.id);}});
const style=document.createElement('style');style.textContent='@keyframes pulse{0%{box-shadow:0 0 0 3px currentColor}70%{box-shadow:0 0 0 10px transparent}100%{box-shadow:0 0 0 3px transparent}}';document.head.appendChild(style);
document.querySelectorAll('[data-ic]').forEach(el=>{el.outerHTML=ic(el.dataset.ic,el.dataset.c,el.dataset.s?+el.dataset.s:undefined);});

/* ========== AUTH GATE ========== */
function displayName(user){
  if(!user)return'';
  return (user.user_metadata&&user.user_metadata.full_name)||(user.email||'').split('@')[0]||'there';
}
function updateSidebarIdentity(user){
  const name=displayName(user);
  setCurrentUserName(name);
  $('#sfName').textContent=name;
  $('#sfEmail').textContent=user.email||'';
  $('#sfAvatar').textContent=name.slice(0,2).toUpperCase();
}
function showLogin(){$('#loginscreen').classList.add('open');$('#app').style.display='none';}
function hideLogin(){$('#loginscreen').classList.remove('open');$('#app').style.display='';}
async function doLogin(){
  const email=$('#loginEmail').value.trim(), password=$('#loginPassword').value;
  const btn=$('#loginBtn'), err=$('#loginError');
  err.style.display='none';
  if(!email||!password){err.textContent='Enter your email and password.';err.style.display='block';return;}
  btn.disabled=true;btn.style.opacity=.6;btn.textContent='Signing in…';
  const{error}=await sb.auth.signInWithPassword({email,password});
  btn.disabled=false;btn.style.opacity=1;btn.textContent='Sign in';
  if(error){err.textContent=error.message||'Sign in failed.';err.style.display='block';}
}
/* ---- local dev bypass: skip the login screen when running `vite` ---- */
// Production builds keep the real gate. In dev we silently grab a session so the app
// boots straight to the workspace — the onAuthStateChange handler below does the rest.
// Needs "Anonymous sign-ins" enabled in the Supabase dashboard (Authentication >
// Sign In / Providers); set VITE_DEV_EMAIL / VITE_DEV_PASSWORD in .env.local to sign
// in as a real user instead.
if(import.meta.env.DEV&&!DEMO){
  sb.auth.getSession().then(async({data})=>{
    if(data&&data.session)return;
    const email=import.meta.env.VITE_DEV_EMAIL, password=import.meta.env.VITE_DEV_PASSWORD;
    const{error}=(email&&password)
      ? await sb.auth.signInWithPassword({email,password})
      : await sb.auth.signInAnonymously();
    if(error){
      console.warn('[dev] auto sign-in failed — showing the login screen:',error.message);
      const err=$('#loginError');
      if(err){err.textContent='Dev auto sign-in failed: '+error.message;err.style.display='block';}
    }
  });
}

let _appReady=false;
sb.auth.onAuthStateChange(async(event,session)=>{
  if(session&&session.user){
    updateSidebarIdentity(session.user);
    setObservedUser(session.user.id);
    if(_appReady)return;                // ignore token-refresh events once already booted
    _appReady=true;
    hideLogin();
    await loadAllData();
    await loadCompliance(); // suppression list + consent log (shows a notice on the Compliance page if the migration is missing)
    await loadSettings(); // packages + stage probabilities (defaults if the table isn't there yet)
    await loadHunterBrief(); // saved Client Hunter brief = the ICP (also supplies the outreach email sender); awaited so the onboarding check below sees it
    renderRepFilter();
    go(hasICP()?'dashboard':'onboarding'); // first login with no ICP yet: offer the guided setup before the rest of the app
  }else{
    setObservedUser(null);
    _appReady=false;
    LEADS.length=0;REPS.length=0;EVENTS.length=0;TASKS.length=0;
    $('#loginEmail').value='';$('#loginPassword').value='';
    showLogin();
  }
});
