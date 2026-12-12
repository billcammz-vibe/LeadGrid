// Shared application state and constants. Everything that more than one feature module needs to
// read or mutate lives here. Collections (LEADS/REPS/EVENTS/POOL/addedProspects) are const arrays/
// sets mutated in place. Values that get *reassigned* are `export let` with a setter — ES module
// live bindings mean importers always see the latest value, but only the owning module (this one)
// is allowed to reassign, so the mutation goes through a setter.

/* ---- pipeline + category constants ---- */
export const STAGES=[
  {id:'new',name:'New',color:'#7C8AA0'},{id:'contacted',name:'Contacted',color:'#F5A524'},
  {id:'replied',name:'Replied',color:'#4D9FFF'},
  {id:'won',name:'Won',color:'#22C55E'},{id:'lost',name:'Lost',color:'#EF4444'}];
export const stageOf=id=>STAGES.find(s=>s.id===id)||STAGES[0];

// The gaps Lead Finder flags a business for. `label` is the filter-chip text; `color` themes the
// per-row pills. Detection logic + per-gap severity weights live in detectGaps() (helpers.js).
export const GAP_TYPES=[
  {type:'unanswered',label:'Unanswered complaints',color:'#F5A524'}, // reviews say no reply / couldn't book / never answered — the Finder's only flag now
  // The types below are no longer produced by the Finder but are kept so leads saved earlier still render.
  {type:'no_website',label:'No website',color:'#EF4444'},
  {type:'weak_site',label:'Weak site',color:'#F5A524'},
  {type:'low_rating',label:'Low rating',color:'#F5A524'},
  {type:'few_reviews',label:'Few reviews',color:'#F5A524'},
  {type:'odd_status',label:'Status issue',color:'#EF4444'},
  {type:'hunter',label:'Client Hunter',color:'#A855F7'}, // a public signal found by Client Hunter (src/hunter.js)
];
export const gapOf=type=>GAP_TYPES.find(g=>g.type===type);

// STARTING values only — the live lists are SETTINGS.searchTypes / SETTINGS.areas, editable in Settings
// and saved per user in workspace_settings (used as-is until a saved row says otherwise).
// Business types the Lead Finder searches when no specific type is typed in. Each is one Google
// Places text query ("<term> in <area>"), so every entry costs one search call per run — trim the
// list to cut cost, add to it to widen coverage. The user can also type any other type into the
// Finder's "Business type" box (e.g. "car rental"), which searches just that.
// A result's category label comes from Google's own place types (inferCategory in helpers.js),
// falling back to the label here for whichever query found it.
export const DEFAULT_SEARCH_TYPES=[
  {cat:'Dental',term:'dentists'},
  {cat:'Medical',term:'medical clinics'},
  {cat:'Veterinary',term:'veterinary clinics'},
  {cat:'Hair & Beauty',term:'hair salons and barbershops'},
  {cat:'Nail Salon',term:'nail salons'},
  {cat:'Spa',term:'spas and beauty clinics'},
  {cat:'Restaurant',term:'restaurants'},
  {cat:'Cafe',term:'cafes'},
  {cat:'Auto Repair',term:'auto repair shops'},
  {cat:'Fitness',term:'gyms and fitness studios'},
  {cat:'Plumbing',term:'plumbers'},
  {cat:'HVAC',term:'HVAC contractors'},
  {cat:'Electrical',term:'electricians'},
  {cat:'Cleaning',term:'cleaning services'},
  {cat:'Landscaping',term:'landscaping companies'},
  {cat:'Real Estate',term:'real estate agencies'},
  {cat:'Legal',term:'law firms'},
  {cat:'Pet Grooming',term:'pet groomers'},
];
// Area autosuggest — not a restriction (the field is free text; any area works, anywhere Google
// Places has data), just a convenience dropdown. Spans every region this app is actively used in.
export const DEFAULT_AREA_SUGGESTIONS=[
  'Mississauga, ON','Oakville, ON','North York, ON','Vaughan, ON','Scarborough, ON','Toronto, ON','Etobicoke, ON','Brampton, ON','Richmond Hill, ON','Markham, ON',
  'Muscat, Oman','Salalah, Oman','Sohar, Oman','Nizwa, Oman','Sur, Oman','Rustaq, Oman',
];

export const AI_SUGG=['Top leads to call today','Which rep is underloaded?','Summarize an area','Unanswered-complaint leads'];

/* ---- consent log + suppression list (see src/compliance.js) ---- */
export const SUPPRESSIONS=[];   // every row, lifted ones included (history); matchSuppression() looks only at the active ones
export const CONSENT=[];        // append-only consent log, newest last
export const complianceStatus={loaded:false,error:''}; // error is set when the migration hasn't been applied

/* ---- user settings (see src/settings.js): their service packages and weighted-pipeline probabilities ---- */
export const PROB_STAGES=['new','contacted','replied'];           // the open stages
export const DEFAULT_STAGE_PROB={new:10,contacted:25,replied:50}; // starting values only — editable in Settings
// Gap severity (0..1). `weights` is each gap type's base severity; `unansweredStep` is what every extra
// unanswered-complaint review adds on top of the base (capped at 1). Only 'unanswered' is produced by
// the Finder now; the rest rank leads saved earlier and break ties when an email picks its angle.
export const DEFAULT_GAP_WEIGHTS={weights:{unanswered:.6,no_website:.7,odd_status:.6,weak_site:.4,low_rating:.28,few_reviews:.16},unansweredStep:.15};
export const SETTINGS={packages:[],stageProb:{...DEFAULT_STAGE_PROB},
  searchTypes:DEFAULT_SEARCH_TYPES.map(t=>({...t})),
  areas:[...DEFAULT_AREA_SUGGESTIONS],
  gapWeights:{weights:{...DEFAULT_GAP_WEIGHTS.weights},unansweredStep:DEFAULT_GAP_WEIGHTS.unansweredStep}};

/* ---- live collections (mutated in place, never reassigned) ---- */
export const LEADS=[];
export const REPS=[];
export const EVENTS=[];
export const HISTORY=[]; // lead_history rows: {id,leadId,at:Date,kind,body,meta}
export const TASKS=[]; // follow-ups (the `tasks` table): {id,leadId,title,description,dueAt:Date,status,completedAt}
export const LEAD_MONITORS=[]; // Phase 6 `lead_monitors` rows: per-lead opportunity-monitoring config/schedule
export const LEAD_SIGNALS=[]; // Phase 6 `lead_signals` rows: detected, evidence-backed changes (new|dismissed|converted)
export const OUTREACH_DRAFTS=[]; // Phase 7 `outreach_drafts` rows: generated/edited outreach messages and their lifecycle status
export const POOL=[]; // prospects surfaced by search, not yet in CRM
export const addedProspects=new Set();

/* ---- app view state (an object, so property mutation is visible everywhere) ---- */
export const state={view:'dashboard',rep:'all',finderCat:'',finderGap:'',finderSort:'score',finderArea:'',finderScanned:0,finderResults:[],finderAdded:new Set(),calWeekOffset:0};

/* ---- other reassignable cross-module runtime values ---- */
export let livePool=[];              // businesses fetched live from Google Places (Lead Finder)
export const setLivePool=v=>{livePool=v;};

export let crmView='table';
export const setCrmView=v=>{crmView=v;};
export let crmFilter='all';
export const setCrmFilter=v=>{crmFilter=v;};

export let tasksTab='overdue'; // Follow-ups view tab: overdue | upcoming | completed
export const setTasksTab=v=>{tasksTab=v;};

export let currentUserName='there';
export const setCurrentUserName=v=>{currentUserName=v;};
