// The always-visible "this is not real" strip for the public demo build.
export function mountDemoBanner() {
  if (document.getElementById('demobanner')) return;
  const el = document.createElement('div');
  el.id = 'demobanner';
  el.setAttribute('role', 'status');
  el.innerHTML = '<b>Demo data</b><span>Every business here is fictional. Nothing is saved, and no live APIs are called.</span><button type="button" data-action="reset-demo">Reset demo</button>';
  document.body.prepend(el);
  document.body.classList.add('has-demo');
}
