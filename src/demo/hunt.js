// A scripted Client Hunter run for the public demo. The browser still drives the real pipeline
// (src/hunter.js: de-duplication, tallying the ballots, the final-check loop) — only the per-stage
// answers that would come from /api/hunt are canned here, so nothing paid is called. Every business
// is fictional (".example" domains never resolve).
//
// The cast: 13 leads come back from the scouts; one is a duplicate, the Teardown removes five, and
// seven survive. The twelve ballots favour Parkdale, Riverbend and Kingston Road. In the final check
// one voter objects to Riverbend and the Teardown overrules the objection — so the replay shows
// dissent being kept rather than hidden.
import { demoFooter } from './footer.js';
const PX = (host, shows, date) => ({ url: `https://${host}`, shows, date });

const L = (scoutId, name, slug, need, proof, contact, fate) => ({
  scoutId, name: `${name} (sample)`, link: `https://${slug}.example`, need, proof, contact, fate: fate || { keep: true },
});
const gone = (code, reason) => ({ keep: false, code, reason });

export const CAST = [
  L(1, 'Parkdale Family Dental', 'parkdale-family-dental', 'Opened last month with a one-page site and no way to book online; the front desk is the only booking route.',
    [PX('news.example/parkdale-dental-opens', 'Local news: new clinic now open on Queen St W', '2026-11-18'), PX('parkdale-family-dental.example/contact', 'Contact page lists a phone number only', '2026-11-30')], 'https://parkdale-family-dental.example/contact',
    { keep: true, reason: 'Both links opened; the opening story and the phone-only contact page match the claim.' }),
  L(1, 'Bloor Street Smiles', 'bloor-street-smiles', 'Says it is "growing" and needs help with new-patient bookings.', [PX('social.example/bloorsmiles/post-17', 'Post about new-patient bookings', '2026-07-02')], 'hello@bloor-street-smiles.example',
    gone('stale', 'The only proof is a post from 5 months ago.')),
  L(2, 'Westmount Chiropractic', 'westmount-chiro', 'Asked in a local forum who builds booking pages for clinics.', [PX('forum.example/t/booking-page-for-clinics', 'Owner asks for a booking-page recommendation', '2026-11-27')], 'https://westmount-chiro.example/contact',
    { keep: true, reason: 'The forum thread is real, recent and written by the clinic owner.' }),
  L(3, 'Kingston Road Physio', 'kingstonroad-physio', 'Two recent public reviews say calls go unanswered and there is no online way to book.', [PX('reviews.example/kingston-road-physio', '2-star review: "no one picks up, no way to book online"', '2026-11-22')], 'https://kingstonroad-physio.example/contact',
    { keep: true, reason: 'The review exists and says what the scout claimed.' }),
  L(3, 'Pinecrest Physio', 'pinecrest-physio', 'Reviewers complain they cannot book appointments.', [PX('reviews.example/pinecrest-physio', 'Review about booking', '2026-11-20')], 'hello@pinecrest-physio.example',
    gone('proof_mismatch', 'The linked review is about parking, not about booking or unanswered calls.')),
  L(4, 'Allandale Vet', 'allandale-vet', 'Site is a 2014 template with no mobile layout.', [PX('allandale-vet.example/', 'Home page', '2026-11-25')], 'https://allandale-vet.example/contact',
    gone('unverifiable', 'None of the proof links could be opened.')),
  L(4, 'Harrow Street Clinic', 'harrow-street-clinic', 'Site footer says "© 2016" and the booking button points to a dead page.', [PX('harrow-street-clinic.example/book', 'Booking page returns an error', '2026-12-01')], 'https://harrow-street-clinic.example/contact',
    { keep: true, reason: 'The booking link really is dead; the footer is from 2016.' }),
  // the same business as Parkdale, found again by a different scout — removed as a duplicate by the browser
  L(5, 'Parkdale Family Dental', 'parkdale-family-dental', 'Posted a freelance job for a "simple booking form".', [PX('jobs.example/freelance/booking-form-dental', 'Freelance job: booking form for a dental clinic', '2026-12-02')], 'https://parkdale-family-dental.example/contact'),
  L(6, 'Riverbend Veterinary', 'riverbend-vet', 'Advertising for a part-time receptionist to "handle bookings and phones" — the service a booking page replaces.', [PX('jobs.example/riverbend-receptionist', 'Job ad: receptionist to manage appointment calls', '2026-11-26')], 'hello@riverbend-vet.example',
    { keep: true, reason: 'The job ad is live and describes exactly the phone-and-booking workload.' }),
  L(6, 'Northwind Dental Group', 'northwind-dental', 'Hiring a front-desk coordinator at three locations.', [PX('jobs.example/northwind-front-desk', 'Job ad: front-desk coordinator', '2026-11-28')], 'hello@northwind-dental.example',
    gone('chain', 'Part of a 40-location group with a central marketing team; unlikely to hire an outside freelancer.')),
  L(7, 'Roncy Family Clinic', 'roncy-family-clinic', 'Recently expanded to a second room.', [PX('news.example/roncy-clinic-expands', 'Clinic adds a second treatment room', '2026-11-19')], 'https://roncy-family-clinic.example/contact',
    gone('already_served', 'Site footer credits an agency that built an online booking flow this year.')),
  L(7, 'Summit Pet Hospital', 'summit-pet-hospital', 'Added two vets this quarter and still takes bookings only by phone.', [PX('summit-pet-hospital.example/team', 'Team page lists two new vets', '2026-11-29')], 'https://summit-pet-hospital.example/contact',
    { keep: true, reason: 'Team page confirms the new vets; no online booking anywhere on the site.' }),
  L(8, 'Lakeview Dental', 'lakeview-dental', 'Three public reviews this month say calls and emails go unanswered.', [PX('reviews.example/lakeview-dental', '3 reviews: "never called back"', '2026-11-30')], 'https://lakeview-dental.example/contact',
    { keep: true, reason: 'The reviews exist, are recent and are about unanswered calls.' }),
];
const byName = new Map(CAST.map((c) => [c.name, c]));
const SCOUT_DROPPED = { 6: 1, 8: 1 }; // leads the server would have dropped for failing the proof-URL check

// name → [budget, fit, timing] and the one-line reason each judge gives
const SCORES = {
  'Parkdale Family Dental (sample)': { budget: [8, 'New clinic investing in a build-out; healthy budget.'], fit: [9, 'No booking at all — exactly what you sell.'], timing: [9, 'Opened last month; decisions are being made now.'] },
  'Riverbend Veterinary (sample)': { budget: [7, 'Already budgeting for a receptionist salary.'], fit: [9, 'The job ad is the booking workload you replace.'], timing: [8, 'The ad is live this week.'] },
  'Kingston Road Physio (sample)': { budget: [7, 'Busy practice with steady revenue.'], fit: [8, 'Reviews point straight at booking and phones.'], timing: [7, 'Complaints are recent but no deadline.'] },
  'Westmount Chiropractic (sample)': { budget: [6, 'Small practice; may stretch for a clear ROI.'], fit: [8, 'The owner asked for this exact service.'], timing: [8, 'Forum post is five days old.'] },
  'Harrow Street Clinic (sample)': { budget: [5, 'Site looks neglected; budget unclear.'], fit: [7, 'A dead booking link is an easy first fix.'], timing: [6, 'No dated trigger.'] },
  'Summit Pet Hospital (sample)': { budget: [7, 'Hiring vets, so revenue is growing.'], fit: [8, 'Phone-only booking at a growing clinic.'], timing: [6, 'Growth is ongoing, not urgent.'] },
  'Lakeview Dental (sample)': { budget: [6, 'Mid-size practice.'], fit: [7, 'Unanswered calls, but the cause may be staffing.'], timing: [6, 'Reviews are recent.'] },
};
// Each voter ranks the survivors a little differently; the team still lands on the same three.
const BALLOTS = [
  ['Parkdale', 'Riverbend', 'Kingston'], ['Riverbend', 'Parkdale', 'Kingston'], ['Parkdale', 'Kingston', 'Riverbend'], ['Parkdale', 'Riverbend', 'Westmount'],
  ['Kingston', 'Parkdale', 'Riverbend'], ['Parkdale', 'Riverbend', 'Kingston'], ['Riverbend', 'Kingston', 'Parkdale'], ['Parkdale', 'Kingston', 'Westmount'],
  ['Riverbend', 'Parkdale', 'Summit'], ['Parkdale', 'Riverbend', 'Kingston'], ['Parkdale', 'Kingston', 'Riverbend'], ['Riverbend', 'Parkdale', 'Kingston'],
];
const find = (pack, short) => pack.find((l) => l.name.startsWith(short));

const DRAFTS = {
  'Parkdale Family Dental (sample)': "Hi — I saw Parkdale Family Dental just opened on Queen St W, and the contact page lists a phone number only. A simple online booking page can take that load off the front desk from day one; I can mock one up for free this week if that would be useful. Would you like to see it?",
  'Riverbend Veterinary (sample)': 'Hi — I saw Riverbend Veterinary is hiring a part-time receptionist to handle bookings and phones. A booking page can cover the routine appointment requests so that role can focus on the harder calls; I can sketch one for free if that would help. Would it be useful to see?',
  'Kingston Road Physio (sample)': 'Hi — a recent public review of Kingston Road Physio mentioned calls going unanswered and no way to book online. A small booking page linked from your Google profile could catch those people; I can mock one up for free. Would you like me to send it over?',
};

// Handles one /api/hunt stage. `body` is exactly what src/hunter.js sends.
export function huntStage(body) {
  const { stage, brief = {} } = body;
  const usage = { cost: 0, unpriced: 0, calls: 1, webSearches: 0 }; // a replay costs nothing; the call count is still real
  const ok = (o) => ({ ...o, usage });

  if (stage === 'scout') {
    const mine = CAST.filter((c) => c.scoutId === body.scoutId);
    return ok({ scoutId: body.scoutId, leads: mine.map((c, i) => ({ id: `s${body.scoutId}-${i + 1}`, scoutId: c.scoutId, scout: '', name: c.name, link: c.link, need: c.need, proof: c.proof, contact: c.contact })), dropped: SCOUT_DROPPED[body.scoutId] || 0 });
  }
  if (stage === 'teardown') {
    return ok({ verdicts: (body.leads || []).map((l) => { const c = byName.get(l.name); const f = (c && c.fate) || { keep: true, reason: 'Proof opened and matches.' }; return { id: l.id, keep: f.keep, code: f.keep ? null : f.code, reason: f.reason || '' }; }) });
  }
  if (stage === 'judge') {
    return ok({ judge: body.judge, scores: (body.leads || []).map((l) => { const s = (SCORES[l.name] || {})[body.judge] || [5, 'Average on this axis.']; return { id: l.id, score: s[0], why: s[1] }; }) });
  }
  if (stage === 'vote') {
    const n = Number(String((body.voter && body.voter.id) || '').replace(/\D/g, '')) || 0;
    const order = BALLOTS[(body.voter && body.voter.id === 'teardown' ? 4 : body.voter && String(body.voter.id).startsWith('judge') ? 6 + (n % 3) : (n - 1 + 12) % 12) % 12];
    let ranking = order.map((s) => find(body.leads || [], s)).filter(Boolean).map((l) => l.id);
    const own = new Set((body.leads || []).filter((l) => body.voter && body.voter.scoutId && l.scoutId === body.voter.scoutId).map((l) => l.id));
    if (ranking.length > 1 && own.has(ranking[0])) ranking = [ranking[1], ranking[0], ...ranking.slice(2)]; // the real server does the same
    return ok({ voter: body.voter && body.voter.id, ranking, why: 'Strongest evidence of a live need, and the proof held up in the Teardown.' });
  }
  if (stage === 'final') {
    const leads = body.leads || [];
    const riv = find(leads, 'Riverbend');
    if (riv && body.voter && body.voter.id === 'scout5') return ok({ voter: 'scout5', answer: 'no', leadId: riv.id, reason: 'The receptionist ad might mean they plan to hire in person rather than buy a tool.' });
    return ok({ voter: body.voter && body.voter.id, answer: 'yes', leadId: '', reason: '' });
  }
  if (stage === 'ruling') {
    return ok({ rulings: (body.objections || []).map((o) => ({ leadId: o.leadId, agree: false, why: 'A receptionist ad is a buying signal for bookings help, not evidence against it.' })) });
  }
  if (stage === 'draft') {
    return ok({ drafts: (body.leads || []).map((l) => { const m = DRAFTS[l.name] || `Hi — I came across ${l.name.replace(' (sample)', '')} and noticed a small gap an online booking page could close. I can mock one up for free; would you like to see it?`; return { id: l.id, message: `${m}\n\n${demoFooter({ name: brief.senderName, company: brief.senderCompany, site: brief.senderSite, address: brief.senderAddress, unsubscribe: brief.unsubscribe })}`, words: m.split(/\s+/).length }; }) });
  }
  const err = new Error(`Unknown stage "${stage}"`); err.status = 400; throw err;
}
