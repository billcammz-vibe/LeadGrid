// Browser error reporting. Does NOTHING unless VITE_SENTRY_DSN is set: the SDK isn't even
// downloaded (it's a dynamic import, so Vite splits it into its own chunk that is only fetched when
// a DSN is configured). Local dev is unaffected.
//
// What is sent: error type, a redacted/truncated message, stack frames (file/function/line), the
// release and the opaque Supabase user id. What is NOT sent — enforced by the allow-list in
// scrub.js, not by remembering to delete things: request bodies, headers, cookies, query strings
// (Supabase filters carry lead names), console output, click/input breadcrumbs, DOM, session replay.
import {scrubEvent,scrubBreadcrumb} from './scrub.js';
import {DEMO} from './demo/flag.js';

let Sentry=null;

export async function initObservability(){
  const dsn=import.meta.env.VITE_SENTRY_DSN;
  if(!dsn||DEMO)return; // the public demo never reports anywhere
  try{
    const S=await import('@sentry/browser');
    S.init({
      dsn,
      environment:import.meta.env.MODE,
      sendDefaultPii:false,
      tracesSampleRate:0,
      maxBreadcrumbs:20,
      defaultIntegrations:false, // explicit minimal set: no replay/feedback/console/DOM-click capture
      integrations:[S.globalHandlersIntegration(),S.dedupeIntegration(),S.linkedErrorsIntegration(),S.breadcrumbsIntegration({console:false,dom:false,history:true,fetch:true,xhr:true,sentry:false})],
      beforeSend:scrubEvent,
      beforeBreadcrumb:scrubBreadcrumb,
    });
    Sentry=S;
  }catch{ /* observability must never stop the app from booting */ }
}

// Tag errors with the signed-in user's opaque id (never email/name). Call after login; pass null on logout.
export function setObservedUser(id){
  if(Sentry)Sentry.setUser(id?{id:String(id)}:null);
}
