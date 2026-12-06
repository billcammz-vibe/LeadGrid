// Pure logic for the suppression list and the consent log (no DOM, no network): normalising addresses,
// matching a recipient against the list, and reading the consent log. src/compliance.js holds the UI and
// the database calls. server/suppression.js enforces the same list on the server; tests/suppress.test.js
// checks the two agree on which entries cover a recipient.

export const REASONS={
  unsubscribed:'Unsubscribed',bounced:'Bounced',complained:'Complained',
  asked_not_to_contact:'Asked not to be contacted',manual:'Added manually',
};
export const BASES={
  express:'Express consent',implied_published:'Implied — address published',
  implied_relationship:'Implied — existing relationship',exempt:'Exempt (you decided)',other:'Other',
};

// "Name <A@B.com>", "mailto:a@b.com", " A@B.COM " → "a@b.com"; '@Example.com' → '@example.com'; else ''.
export function normAddress(v){
  let s=String(v==null?'':v).trim();
  const angle=s.match(/<([^<>]+)>/); if(angle)s=angle[1];
  s=s.replace(/^mailto:/i,'').trim().toLowerCase();
  if(/^[^@\s]+@[^@\s]+$/.test(s)||/^@[^@\s]+$/.test(s))return s;
  return '';
}
export const isEmail=s=>/^[^@\s]+@[^@\s]+$/.test(String(s||''));
export const isDomainEntry=s=>/^@[^@\s]+$/.test(String(s||''));

export function hostOf(url){
  if(url==null||String(url).trim()==='')return '';
  try{return new URL(/^[a-z][a-z0-9+.-]*:/i.test(String(url))?String(url):'https://'+String(url)).hostname.toLowerCase().replace(/\.$/,'');}catch{return '';}
}
// Every list entry that would cover this recipient: the address, its domain, and the domain of the
// business's website (with and without www). Same rule as candidates() in server/suppression.js.
export function candidates({email,web}={}){
  const out=new Set();
  const e=isEmail(normAddress(email))?normAddress(email):'';
  if(e){out.add(e);out.add('@'+e.split('@')[1]);}
  const h=hostOf(web);
  if(h){out.add('@'+h);out.add('@'+h.replace(/^www\./,''));}
  return [...out];
}

// The ACTIVE (not lifted) entry covering this recipient, preferring the exact address over a domain, or null.
export function matchSuppression(target,list){
  const cands=candidates(typeof target==='string'?{email:target}:target||{});
  const active=(list||[]).filter(s=>!s.liftedAt);
  for(const c of cands.filter(c=>!isDomainEntry(c)))for(const s of active)if(s.address===c)return s;
  for(const c of cands.filter(isDomainEntry))for(const s of active)if(s.address===c)return s;
  return null;
}

// Pull addresses out of pasted text (one per line, or separated by commas/semicolons/spaces); dedupes.
export function parseAddresses(text){
  const seen=new Set(), out=[], bad=[];
  String(text||'').split(/[\n,;]+/).map(x=>x.trim()).filter(Boolean).forEach(tok=>{
    const a=normAddress(tok);
    if(!a){bad.push(tok);return;}
    if(!seen.has(a)){seen.add(a);out.push(a);}
  });
  return {addresses:out,invalid:bad};
}

// The newest consent record for an address, with whether it has lapsed; null when there is none.
export function consentFor(address,records,now=new Date()){
  const a=normAddress(address); if(!a||!isEmail(a))return null;
  const mine=(records||[]).filter(r=>r.address===a).sort((x,y)=>new Date(y.createdAt)-new Date(x.createdAt));
  if(!mine.length)return null;
  const r=mine[0];
  const expired=!!r.expiresOn&&new Date(r.expiresOn+'T23:59:59')<now;
  return {...r,expired};
}

export const dbSuppressionToClient=r=>({id:r.id,leadId:r.lead_id||null,address:r.address,reason:r.reason,source:r.source||'',note:r.note||'',
  createdAt:r.created_at,liftedAt:r.lifted_at||null,liftedNote:r.lifted_note||''});
export const dbConsentToClient=r=>({id:r.id,leadId:r.lead_id||null,address:r.address,basis:r.basis,source:r.source||'',note:r.note||'',
  obtainedOn:r.obtained_on,expiresOn:r.expires_on||null,createdAt:r.created_at});

// CSV for the "download" buttons: proof you can keep outside the app. Formula-injection safe (a leading
// = + - @ is prefixed with a quote) and quoted per RFC 4180.
export function toCsv(rows,cols){
  const cell=v=>{let s=String(v==null?'':v); if(/^[=+\-@\t\r]/.test(s))s="'"+s; return '"'+s.replace(/"/g,'""')+'"';};
  return [cols.map(c=>cell(c.label)).join(','),...rows.map(r=>cols.map(c=>cell(c.get(r))).join(','))].join('\r\n');
}
