// Fictional data for the README screenshots AND the public demo build (VITE_DEMO_MODE). Every
// business, person, review and URL below is invented (".test" / ".example" domains are reserved and
// never resolve). Nothing here is real or comes from a real account.
const iso = (daysAgo, h = 10) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(h, 0, 0, 0); return d.toISOString(); };
const inDays = (n, h = 10) => iso(-n, h);

export const reps = [
  { id: 'rep-1', name: 'Alex Morgan', init: 'AM', color: '#2F6BFF', area: 'Toronto West', created_at: iso(60), owner_id: 'demo-user' },
  { id: 'rep-2', name: 'Sam Rivera', init: 'SR', color: '#22C55E', area: 'Toronto East', created_at: iso(59), owner_id: 'demo-user' },
];

const review = (author, rating, time, text, theme) => ({ author, rating, time, text, theme: theme || null, complaint: !!theme, full: true });

const base = (o) => ({
  owner_id: 'demo-user', source_id: null, province: 'ON', postal: '', street: '', address: '', lat: 43.65, lng: -79.38, phone: '(416) 555-0100',
  website: true, web: null, email: null, business_status: 'OPERATIONAL', site_audit: null, socials: {}, reviews: [], review_summary: null,
  hot: false, gaps: null, gap_summary: null, demand_signal: null, notes: null, next_action: null, next_action_at: null,
  enrich_checked: false, enrich_ok: null, enrich_note: null, value: null, created_at: iso(30), updated_at: iso(2), ...o,
});

export const leads = [
  base({
    id: 'lead-1', name: 'Maple Row Dental (sample)', cat: 'Dental', city: 'Toronto', rating: 4.4, review_count: 212, stage: 'replied', rep_id: 'rep-1', value: 4800, score: 78,
    web: 'https://maplerow-dental.example', phone: '(416) 555-0142', email: 'front.desk@maplerow-dental.example', enrich_checked: true, enrich_ok: true,
    socials: { instagram: 'maplerowdental', facebook: 'maplerowdental', google: 'Google Business Profile' },
    site_audit: { speedScore: 38, mobileOk: false, httpsOk: true, hasBooking: false, issues: ['slow load on mobile', 'no online booking link'] },
    gaps: [{ type: 'unanswered', tag: '3 reviews: never answered, couldn\'t book', sev: 0.9 }], gap_summary: '3 reviews: never answered, couldn\'t book · 4.4★ · 212 reviews', demand_signal: 0.88,
    next_action: 'Send the 2-minute booking-page mock-up', next_action_at: inDays(2, 9), notes: 'Replied to the first email. Asked what a booking page would cost.',
    reviews: [
      review('Priya N.', 2, '3 weeks ago', 'Called four times over two days and nobody ever answers the phone. Ended up booking somewhere else.', 'never answered'),
      review('Dan K.', 2, 'a month ago', 'I couldn\'t book online, the website just loads forever on my phone, and the front desk never called me back.', "couldn't book"),
      review('Marguerite L.', 5, '2 months ago', 'Dr. Chen is wonderful and gentle. Highly recommend the clinic itself.', null),
      review('Tom B.', 3, '2 months ago', 'Great hygienist but getting an appointment is a hassle, I left two voicemails with no reply.', 'no reply'),
    ],
  }),
  base({ id: 'lead-2', name: 'Harbourfront Physio (sample)', cat: 'Physiotherapy', city: 'Toronto', rating: 4.6, review_count: 168, stage: 'contacted', rep_id: 'rep-1', value: 3200, score: 71, web: 'https://harbourfront-physio.example',
    gaps: [{ type: 'unanswered', tag: '2 reviews: no reply', sev: 0.75 }], gap_summary: '2 reviews: no reply · 4.6★ · 168 reviews', demand_signal: 0.85, next_action: 'Follow up Thursday', next_action_at: inDays(3, 14),
    reviews: [review('Aisha R.', 2, 'a month ago', 'No reply to my email or my voicemail for a week. Unresponsive front desk.', 'no reply')] }),
  base({ id: 'lead-3', name: 'Corner Loaf Bakery (sample)', cat: 'Bakery', city: 'Toronto', rating: 4.7, review_count: 540, stage: 'new', rep_id: 'rep-2', score: 64, web: 'https://cornerloaf.example',
    gaps: [{ type: 'unanswered', tag: '2 reviews: never answered', sev: 0.75 }], gap_summary: '2 reviews: never answered · 4.7★ · 540 reviews', demand_signal: 0.94,
    reviews: [review('Joel P.', 3, '3 weeks ago', 'Tried to order a custom cake, phone rings out and nobody answers.', 'never answered')] }),
  base({ id: 'lead-4', name: 'Eastside Auto Care (sample)', cat: 'Auto repair', city: 'Toronto', rating: 4.3, review_count: 96, stage: 'new', rep_id: 'rep-2', score: 52, web: 'https://eastside-autocare.example',
    gaps: [{ type: 'unanswered', tag: '1 review: couldn\'t book', sev: 0.6 }], gap_summary: '1 review: couldn\'t book · 4.3★ · 96 reviews', demand_signal: 0.72,
    reviews: [review('Wei Z.', 2, 'a month ago', "I couldn't book an appointment, no online option and nobody picked up.", "couldn't book")] }),
  base({ id: 'lead-5', name: 'Lakeshore Vet Clinic (sample)', cat: 'Veterinary', city: 'Toronto', rating: 4.5, review_count: 301, stage: 'won', rep_id: 'rep-1', value: 6500, score: 83, web: 'https://lakeshore-vet.example',
    gaps: [{ type: 'unanswered', tag: '4 reviews: never answered', sev: 1 }], gap_summary: '4 reviews: never answered · 4.5★ · 301 reviews', demand_signal: 0.9, notes: 'Signed the website + booking package.' }),
  base({ id: 'lead-6', name: 'Queen St Barbers (sample)', cat: 'Barber', city: 'Toronto', rating: 4.8, review_count: 410, stage: 'contacted', rep_id: 'rep-2', value: 1800, score: 60, web: 'https://queenstbarbers.example',
    gaps: [{ type: 'unanswered', tag: '2 reviews: no reply', sev: 0.75 }], gap_summary: '2 reviews: no reply · 4.8★ · 410 reviews', demand_signal: 0.93 }),
  base({ id: 'lead-7', name: 'Greenleaf Landscaping (sample)', cat: 'Landscaping', city: 'Toronto', rating: 4.2, review_count: 88, stage: 'lost', rep_id: 'rep-1', value: 2400, score: 48, web: 'https://greenleaf-landscaping.example',
    gaps: [{ type: 'unanswered', tag: '1 review: no reply', sev: 0.6 }], gap_summary: '1 review: no reply · 4.2★ · 88 reviews', demand_signal: 0.7, notes: 'Went with a cheaper agency.' }),
  base({ id: 'lead-8', name: 'North Star Yoga (sample)', cat: 'Fitness studio', city: 'Toronto', rating: 4.9, review_count: 275, stage: 'new', rep_id: 'rep-2', score: 58, web: 'https://northstaryoga.example',
    gaps: [{ type: 'unanswered', tag: '2 reviews: couldn\'t book', sev: 0.75 }], gap_summary: '2 reviews: couldn\'t book · 4.9★ · 275 reviews', demand_signal: 0.92 }),
  base({ id: 'lead-9', name: 'Bayview Orthodontics (sample)', cat: 'Dental', city: 'Toronto', rating: 4.6, review_count: 190, stage: 'replied', rep_id: 'rep-1', value: 5200, score: 69, web: 'https://bayview-ortho.example',
    gaps: [{ type: 'unanswered', tag: '3 reviews: never answered', sev: 0.9 }], gap_summary: '3 reviews: never answered · 4.6★ · 190 reviews', demand_signal: 0.86 }),
];

export const events = [
  { id: 'ev-1', owner_id: 'demo-user', lead_id: 'lead-1', rep_id: 'rep-1', type: 'call', starts_at: inDays(2, 9), duration_minutes: 30 },
  { id: 'ev-2', owner_id: 'demo-user', lead_id: 'lead-2', rep_id: 'rep-1', type: 'call', starts_at: inDays(3, 14), duration_minutes: 30 },  { id: 'ev-3', owner_id: 'demo-user', lead_id: 'lead-9', rep_id: 'rep-1', type: 'meeting', starts_at: inDays(5, 11), duration_minutes: 45 },
  { id: 'ev-4', owner_id: 'demo-user', lead_id: 'lead-6', rep_id: 'rep-2', type: 'call', starts_at: inDays(1, 15), duration_minutes: 20 },
];

export const history = [
  { id: 'h-1', lead_id: 'lead-1', at: iso(9), kind: 'stage', body: 'Stage changed to Contacted', meta: {} },
  { id: 'h-2', lead_id: 'lead-1', at: iso(6), kind: 'email', body: 'Outreach email drafted', meta: {} },
  { id: 'h-3', lead_id: 'lead-1', at: iso(4), kind: 'stage', body: 'Stage changed to Replied', meta: {} },  { id: 'h-4', lead_id: 'lead-2', at: iso(5), kind: 'stage', body: 'Stage changed to Contacted', meta: {} },
  { id: 'h-5', lead_id: 'lead-5', at: iso(14), kind: 'stage', body: 'Stage changed to Won', meta: {} },
  { id: 'h-6', lead_id: 'lead-7', at: iso(11), kind: 'stage', body: 'Stage changed to Lost', meta: {} },
  { id: 'h-7', lead_id: 'lead-6', at: iso(3), kind: 'stage', body: 'Stage changed to Contacted', meta: {} },
];

export const tasks = [
  { id: 'task-1', owner_id: 'demo-user', lead_id: 'lead-1', title: 'Send the booking-page mock-up', description: 'Promised in the last reply — 2-minute Loom + a static mock.', due_at: inDays(-2, 10), status: 'open', completed_at: null, created_at: iso(5) },
  { id: 'task-2', owner_id: 'demo-user', lead_id: 'lead-2', title: 'Follow up on the proposal', description: '', due_at: inDays(1, 14), status: 'open', completed_at: null, created_at: iso(3) },
  { id: 'task-3', owner_id: 'demo-user', lead_id: 'lead-6', title: 'Check in after the demo', description: 'They wanted a week to think it over.', due_at: inDays(2, 11), status: 'open', completed_at: null, created_at: iso(2) },
  { id: 'task-4', owner_id: 'demo-user', lead_id: 'lead-5', title: 'Kickoff call', description: 'Deal signed — schedule the first build call.', due_at: iso(6), status: 'done', completed_at: iso(5), created_at: iso(8) },
];

export const brief = {
  offer: 'Online booking pages and a fast mobile site for local clinics',
  price: '$2,000 – $6,000',
  idealClient: 'Independent dental, physio and vet clinics with 5–20 staff',
  area: 'Toronto, ON', senderName: 'Alex Morgan', senderCompany: 'Sample Studio', senderSite: 'https://sample-studio.example', senderCity: 'Toronto',
  senderAddress: '100 Example Street, Toronto, ON M5V 0A1', unsubscribe: 'unsubscribe@sample-studio.example',
};

/* ---- one finished hunt (shape = what src/hunter.js persists in hunts.result) ---- */
const proof = (host, shows, date) => ({ url: `https://${host}`, shows, date });
const top = [
  { id: 'r0-s1-1', scoutId: 1, scout: 'New openings', name: 'Parkdale Family Dental (sample)', link: 'https://parkdale-family-dental.example', need: 'Opened last month with a one-page site and no way to book online; the front desk is the only booking route.',
    proof: [proof('news.example/parkdale-dental-opens', 'Local news: new clinic now open on Queen St W', '2026-11-18'), proof('parkdale-family-dental.example/contact', 'Contact page lists a phone number only', '2026-11-30')], contact: 'https://parkdale-family-dental.example/contact',
    scores: { budget: 8, fit: 9, timing: 9 }, points: 31, yes: 12, of: 12 },
  { id: 'r0-s6-2', scoutId: 6, scout: 'Hiring now', name: 'Riverbend Veterinary (sample)', link: 'https://riverbend-vet.example', need: 'Advertising for a part-time receptionist to "handle bookings and phones" — the service a booking page replaces.',
    proof: [proof('jobs.example/riverbend-receptionist', 'Job ad: receptionist to manage appointment calls', '2026-11-26')], contact: 'hello@riverbend-vet.example',
    scores: { budget: 7, fit: 9, timing: 8 }, points: 24, yes: 11, of: 12 },
  { id: 'r0-s3-1', scoutId: 3, scout: 'Bad reviews', name: 'Kingston Road Physio (sample)', link: 'https://kingstonroad-physio.example', need: 'Two recent public reviews say calls go unanswered and there is no online way to book.',
    proof: [proof('reviews.example/kingston-road-physio', '2-star review: "no one picks up, no way to book online"', '2026-11-22')], contact: 'https://kingstonroad-physio.example/contact',
    scores: { budget: 7, fit: 8, timing: 7 }, points: 17, yes: 12, of: 12 },
];
const removed = [
  { lead: { name: 'Northwind Dental Group (sample)' }, code: 'chain', reason: 'Part of a 40-location group with a central marketing team; unlikely to hire an outside freelancer.' },
  { lead: { name: 'Bloor Street Smiles (sample)' }, code: 'stale', reason: 'The only proof is a post from 5 months ago.' },
  { lead: { name: 'Pinecrest Physio (sample)' }, code: 'proof_mismatch', reason: 'The linked review is about parking, not about booking or unanswered calls.' },
  { lead: { name: 'Allandale Vet (sample)' }, code: 'unverifiable', reason: 'None of the proof links could be opened.' },
  { lead: { name: 'Roncy Family Clinic (sample)' }, code: 'already_served', reason: 'Site footer credits an agency that built an online booking flow this year.' },
  { lead: { name: 'Danforth Dental Care (sample)' }, code: 'duplicate', reason: 'Found by more than one scout.' },
];
export const huntResult = {
  step: '', error: '', notes: [], round: 0, cost: 1.42, unpriced: 0, calls: 74, searches: 21,
  scouts: ['New openings', 'Asking for help', 'Bad reviews', 'Old websites', 'Freelance jobs', 'Hiring now', 'Growing fast', 'No replies'].map((name, i) => ({ id: i + 1, name, status: 'done', n: [3, 2, 4, 3, 1, 4, 1, 2][i], dropped: [0, 1, 1, 0, 0, 2, 0, 1][i], error: '' })),
  leads: Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, name: `Lead ${i}` })),
  survivors: top.map((t) => ({ ...t })).concat(Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, name: `Survivor ${i}` }))),
  removed,
  judges: { budget: 'done', fit: 'done', timing: 'done' },
  ballots: [], ballotsDone: 12, ballotsFailed: 0,
  tally: top.map((t) => ({ id: t.id, points: t.points, firsts: 5 })),
  finalRounds: [
    { round: 1, top: top.map((t) => t.id), responded: 12, yes: 11, noes: [{ label: 'Scout 5 (Freelance jobs)', leadId: 'r0-s6-2', reason: 'The receptionist ad might mean they plan to hire in person rather than buy a tool.' }], rulings: [{ leadId: 'r0-s6-2', agree: false, why: 'A receptionist ad is a buying signal for bookings help, not evidence against it.' }] },
  ],
  top, drafts: Object.fromEntries(top.map((t) => [t.id, { id: t.id, words: 62, message: `Hi — I saw ${t.name.replace(' (sample)', '')} ${t.id.includes('s1') ? 'just opened on Queen St W' : t.id.includes('s6') ? 'is hiring a receptionist to handle bookings' : 'has a couple of reviews mentioning unanswered calls'}. A simple online booking page can take that load off the phones; I can mock one up for free this week if that would be useful. Would you like to see it?` }])),
  draftError: '', runnerUps: ['Lakeview Dental', 'Eglinton Vet'], topReason: '2 of 6 removed leads: it was a large chain that won\'t hire someone like you.', disagreement: [{ label: 'Scout 5 (Freelance jobs)', leadId: 'r0-s6-2', leadName: 'Riverbend Veterinary (sample)', reason: 'The receptionist ad might mean they plan to hire in person rather than buy a tool.', ruling: 'A receptionist ad is a buying signal for bookings help, not evidence against it.' }],
  outcome: 'found', startedAt: Date.now() - 9 * 60000, running: false, cancelled: false,
};
export const hunts = [{ id: 'hunt-1', created_at: iso(1), summary: top.map((t) => t.name).join(' · '), status: 'done', cost: 1.42, cost_unpriced: 0, result: huntResult, brief }];

/* ---- /api responses ---- */
const places = [
  ['Maple Row Dental', 'dentist', 4.4, 212, 'Priya N.', 'Called four times over two days and nobody ever answers the phone.'],
  ['Harbourfront Physio', 'physiotherapist', 4.6, 168, 'Aisha R.', 'No reply to my email or my voicemail for a week. Unresponsive front desk.'],
  ['Corner Loaf Bakery', 'bakery', 4.7, 540, 'Joel P.', 'Tried to order a custom cake, phone rings out and nobody answers.'],
  ['Eastside Auto Care', 'car_repair', 4.3, 96, 'Wei Z.', "I couldn't book an appointment, no online option and nobody picked up."],
  ['Lakeshore Vet Clinic', 'veterinary_care', 4.5, 301, 'Sam T.', 'Never got a call back about my dog\'s appointment.'],
  ['Queen St Barbers', 'hair_care', 4.8, 410, 'Luis G.', 'No response to any message I sent. Hard to get through.'],
  ['Quiet Corner Cafe', 'cafe', 4.5, 120, 'Nina F.', 'Lovely coffee and friendly staff.'],
].map(([name, type, rating, n, author, text], i) => ({
  id: `demo-place-${i}`, displayName: { text: name + ' (sample)' }, formattedAddress: `${100 + i * 7} Example St, Toronto, ON M5V ${i}A1, Canada`, types: [type, 'establishment'],
  location: { latitude: 43.64 + i * 0.01, longitude: -79.4 + i * 0.01 }, nationalPhoneNumber: `(416) 555-01${10 + i}`, websiteUri: `https://${name.toLowerCase().replace(/[^a-z]+/g, '-')}.example`,
  rating, userRatingCount: n, businessStatus: 'OPERATIONAL', googleMapsUri: 'https://maps.example/x',
  addressComponents: [{ longText: 'Toronto', types: ['locality'] }, { longText: 'Ontario', shortText: 'ON', types: ['administrative_area_level_1'] }],
  reviews: [{ rating: 2, text: { text }, relativePublishTimeDescription: '3 weeks ago', authorAttribution: { displayName: author } }],
}));
export const api = {
  places,
  summary: { themes: [
    { text: 'Phone calls go unanswered', sentiment: 'negative', supportingQuote: 'nobody ever answers the phone' },
    { text: 'No easy way to book online', sentiment: 'negative', supportingQuote: "I couldn't book online, the website just loads forever on my phone" },
    { text: 'Clinicians praised', sentiment: 'positive', supportingQuote: 'Dr. Chen is wonderful and gentle' },
  ], summary: 'Patients like the clinicians but repeatedly say they cannot reach the front desk or book online.', reviewsUsed: 4, model: 'sample' },
  email: { subject: 'A quick idea for Maple Row Dental', body: "Hi there,\n\nI read a few recent reviews of Maple Row Dental. Patients praise Dr. Chen, but a couple mention trying to book online and not getting through on the phone.\n\nOne small idea: a mobile-friendly booking page linked from your Google profile, so people can book without calling. I'm happy to mock one up for free so you can see it.\n\nWould it be useful if I sent that over?\n\nAlex Morgan\nSample Studio · Toronto", angle: 'unanswered', model: 'sample' },
};

/* ---- extras used only by the public demo build (src/demo/) ---- */
export const demoUser = { id: 'demo-user', aud: 'authenticated', role: 'authenticated', email: 'demo@leadgrid.example', app_metadata: {}, user_metadata: { full_name: 'Demo visitor' }, created_at: iso(60) };

// Fake "Claude spend" rows (same shape as the api_usage table) so the dashboard spend panel has numbers.
export const usage = (() => {
  const rows = [];
  const add = (route, cost, d, h) => rows.push({ route, estimated_cost: cost, created_at: iso(d, h) });
  for (let d = 0; d < 28; d++) {
    if (d % 2 === 0) add('generate-email', 0.006, d, 11);
    if (d % 3 === 0) add('summarize-reviews', 0.004, d, 10);
    if (d % 4 === 1) add('assistant', 0.031, d, 15);
  }
  add('hunt', 1.42, 1, 9); add('hunt', 1.18, 12, 9); add('hunt', 1.51, 21, 9);
  return rows;
})();

/* ---- consent log + suppression list (demo) ---- */
// A few leads get an email address so the consent states are visible: recorded, lapsed, missing, suppressed.
const emails = { 'lead-2': 'reception@harbourfront-physio.example', 'lead-3': 'orders@cornerloaf.example', 'lead-4': 'info@eastside-autocare.example', 'lead-5': 'hello@lakeshore-vet.example', 'lead-6': 'book@queenstbarbers.example' };
leads.forEach((l) => { if (emails[l.id]) l.email = emails[l.id]; });
const rec = (id, lead_id, address, basis, source, obtained, expires, daysAgo) => ({ id, owner_id: 'demo-user', lead_id, address, basis, source, note: '', obtained_on: obtained, expires_on: expires, created_at: iso(daysAgo) });
export const consent = [
  rec('con-1', 'lead-1', 'front.desk@maplerow-dental.example', 'express', 'They emailed first asking about online booking (thread of 2026-11-02)', '2026-11-02', null, 30),
  rec('con-2', 'lead-2', 'reception@harbourfront-physio.example', 'implied_published', 'Address published on https://harbourfront-physio.example/contact, no "do not send" notice', '2026-11-20', '2027-05-20', 14),
  rec('con-3', 'lead-5', 'hello@lakeshore-vet.example', 'implied_relationship', 'Signed the website + booking package 2026-11-22', '2026-11-22', null, 13),
  rec('con-4', 'lead-6', 'book@queenstbarbers.example', 'implied_published', 'Address published on their booking page', '2026-04-01', '2026-10-01', 120),
];
const sup = (id, lead_id, address, reason, source, daysAgo, lifted) => ({ id, owner_id: 'demo-user', lead_id, address, reason, source, note: '', created_at: iso(daysAgo), lifted_at: lifted ? iso(lifted[0]) : null, lifted_note: lifted ? lifted[1] : '' });
export const suppressions = [
  sup('sup-1', 'lead-4', 'info@eastside-autocare.example', 'unsubscribed', 'Replied "unsubscribe" to the outreach email, 2026-11-28', 8),
  sup('sup-2', null, '@northwind-dental.example', 'asked_not_to_contact', 'Front desk said by phone to stop', 21),
  sup('sup-3', null, 'owner@oldclinic.example', 'bounced', 'Hard bounce', 30, [3, 'Typo fixed; they confirmed the new address']),
];
