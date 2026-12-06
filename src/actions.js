// Delegated event handling — the replacement for inline on* attributes.
//
// Markup carries data, never code:
//     <button data-action="open-lead" data-id="r_123">…</button>
// and each view registers ONE listener per event type on its container:
//     delegate($('#v-crm'),{'open-lead':({id})=>openLead(id)});
//
// Why this is safer: an id is only ever read back from `dataset` as a plain string. It is never
// spliced into a piece of JavaScript source (the old `onclick="openLead('${id}')"` form, where one
// stray quote in an id breaks out of the string). Attributes still get escAttr() for the HTML layer.
//
// Click handlers use `data-action`. Other events use `data-on-<event>` (the attribute name says which
// event it answers), so one element can answer several:
//     <input data-on-input="area-suggest" data-on-focusin="area-show" data-on-focusout="area-hide">
//     delegate(container,{'area-suggest':fn},'input','on-input');
// (focus/blur don't bubble, so use focusin/focusout.)
//
// Rules (so nesting behaves the way the old inline handlers did):
//  * The innermost element with the attribute wins, so a delete button inside a clickable row only
//    deletes.
//  * A click on a link/button/input that has NO matching attribute of its own is left alone — it does
//    its native thing and does not trigger an enclosing row's action (this replaces the old
//    `onclick="event.stopPropagation()"` on links).
//  * The handler gets { id, el, event, data } — `el` is the element carrying the attribute, `data` its
//    whole dataset (data-id, data-view, …).
const INTERACTIVE='a[href],button,input,select,textarea,label,summary';

export function delegate(container,handlers,type='click',attr='action'){
  if(!container)return;
  const name='data-'+attr;
  container.addEventListener(type,event=>{
    const t=event.target;
    if(!t||!t.closest)return;
    const el=t.closest(`[${name}],${INTERACTIVE}`);
    if(!el||!container.contains(el)||!el.hasAttribute(name))return; // nothing actionable, or a native control
    const fn=handlers[el.getAttribute(name)];
    if(!fn)return;
    fn({id:el.dataset.id,el,event,data:el.dataset});
  });
}
