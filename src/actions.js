// Delegated event handling — the replacement for inline on* attributes.
//
// Markup carries data, never code:
//     <button data-action="open-lead" data-id="r_123">…</button>
// and each view registers ONE listener on its container:
//     delegate($('#v-crm'),{'open-lead':({id})=>openLead(id)});
//
// Why this is safer: an id is only ever read back from `dataset` as a plain string. It is never
// spliced into a piece of JavaScript source (the old `onclick="openLead('${id}')"` form, where one
// stray quote in an id breaks out of the string). Attributes still get escAttr() for the HTML layer.
//
// Rules (so nesting behaves the way the old inline handlers did):
//  * The innermost [data-action] wins, so a delete button inside a clickable row only deletes.
//  * A click on a link/button/input that has NO data-action of its own is left alone — it does its
//    native thing and does not trigger an enclosing row's action (this replaces the old
//    `onclick="event.stopPropagation()"` on links).
//  * The handler gets { id, el, event, data } — `el` is the element carrying data-action, `data` its
//    whole dataset (data-id, data-view, …).
const INTERACTIVE='a[href],button,input,select,textarea,label,summary';

export function delegate(container,handlers,type='click'){
  if(!container)return;
  container.addEventListener(type,event=>{
    const t=event.target;
    if(!t||!t.closest)return;
    const el=t.closest(`[data-action],${INTERACTIVE}`);
    if(!el||!container.contains(el)||!el.dataset.action)return; // nothing actionable, or a native control
    const fn=handlers[el.dataset.action];
    if(!fn)return;
    fn({id:el.dataset.id,el,event,data:el.dataset});
  });
}
