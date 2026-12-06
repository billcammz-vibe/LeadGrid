# LeadGrid

**A client-finding pipeline for freelancers and small agencies: it finds local businesses with a fixable problem, enriches them, drafts the outreach, and tracks the deal — and a multi-agent "Client Hunter" searches the live web for buying signals, then tries to prove its own leads wrong before showing you any.**

[![CI](https://github.com/billcammz-vibe/LeadGrid/actions/workflows/ci.yml/badge.svg)](https://github.com/billcammz-vibe/LeadGrid/actions/workflows/ci.yml)
[![Node 22](https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-see%20LICENSE-lightgrey)](LICENSE)

**Live demo:** https://leadgrid-demo.vercel.app — no sign-in. It runs entirely in your browser on **fictional sample data** (a yellow "Demo data" banner is always shown): open a lead to see the review summary and outreach email, try the Finder, ask the assistant, or press *Start hunt* to watch a scripted Client Hunter replay. Nothing is saved, no live APIs are called, and no real pipeline is exposed — it is a separate deployment with no keys. How that is enforced, and what it is not, is in [Public demo](docs/SETUP.md#public-demo).

The real app ([leadgrid-two.vercel.app](https://leadgrid-two.vercel.app)) is restricted to an allow-listed account (see [Security](#security-and-correctness-decisions)), so a visitor there sees only the login screen. The screenshots below come from the same fictional data; `npm run screenshots` regenerates them.

![Client Hunter results](docs/screenshots/5-hunter.png)
<sub>Client Hunter output (sample data). Every business, review and URL in the screenshots is invented.</sub>

---

## The problem

If you sell a service to local businesses — websites, booking, reviews, automation — the hard part isn't the work, it's finding who needs it. Doing that by hand means scrolling Google Maps, reading reviews for hints that a business is losing customers, opening their website to see if it's any good, hunting for a contact, writing a message, and remembering to follow up. It is slow, repetitive, and most of the candidates turn out to be wrong: closed, a chain, already served, or a signal that went stale months ago.

LeadGrid automates the slow parts and, more importantly, **refuses to show you leads it can't back up**.

## What it does

Four stages, one app.

### 1 · Find
Searches Google Places across a configurable list of business types in an area and keeps only businesses that have a phone number, 50+ reviews, and at least one review whose text complains customers got no reply, couldn't get through, or couldn't book. The business is losing enquiries it already pays to attract. Leads are scored by complaint severity × demand (rating and review volume).

![Find](docs/screenshots/1-find.png)

### 2 · Enrich
Each lead is enriched with the business's Instagram/Facebook (scraped from its own site, falling back to a web search), a PageSpeed/Lighthouse check of the website (speed, mobile-friendliness, HTTPS) plus a scan for an online-booking link, and a Claude summary of what its reviews say. The review summary is constrained: every theme must carry a quote, and a theme is discarded unless its quote appears verbatim in the saved reviews (compared after case and quote-mark normalisation).

<table><tr>
<td><img src="docs/screenshots/2-enrich.png" alt="Lead drawer: reviews"></td>
<td><img src="docs/screenshots/2b-enrich-details.png" alt="Lead drawer: site audit and details"></td>
</tr></table>

### 3 · Engage
Claude drafts a first email from the facts saved on the lead (the complaints, the site check) in the sender's own details. **Nothing is ever sent automatically**: drafts land in an editable box with Open-in-Gmail / default-mail / copy.

![Engage](docs/screenshots/3-engage.png)

### 4 · Track
A CRM with table and pipeline views, per-lead history, a calendar, reps, and a dashboard. Deal values are entered by the user, never guessed; unvalued leads are excluded from pipeline totals and reported separately. There is also an AI assistant that answers questions about the pipeline using server-side tool calls against the user's own rows.

![Track](docs/screenshots/4-track.png)

---

## Client Hunter

The Find stage works from one source (Google reviews). Client Hunter is the other way round: describe what you sell and who you want, and a team of 12 model "roles" looks for **businesses that are publicly showing a buying signal right now** — a new opening, a job ad for work your service replaces, a post asking for exactly what you do — and hands back the top three with proof and a draft first message.

The interesting problem is not *finding* candidates, it's that **an LLM sourcing facts will confidently invent them**: a plausible business, a plausible link, a review that was never written. So most of the pipeline is about not trusting the model.

1. **8 specialised scouts** each search the live web (Anthropic's web-search tool, capped searches per scout) for one signal: new openings, people asking for help, bad reviews, old websites, freelance briefs, businesses hiring, fast growth, unanswered reviews. Each returns up to 5 leads with proof URLs.
2. **Provenance check (code, not a prompt).** A scout's proof URL is only accepted if it appeared in that scout's own web-search results during that run. Leads citing a URL the search never returned are dropped before anything else sees them. Leads with a personal-looking phone number as the "contact" are dropped too.
3. **The Teardown critic opens the proof links itself.** The server fetches each lead's proof pages (and the business's own page, up to 4 pages per lead) and gives a separate model call the scout's claim alongside the text that was actually fetched (not the scout's reasoning or search results), with a prompt whose sole job is to *break* leads: not real/closed, proof doesn't show the claim, signal older than 60 days, big chain, already served, duplicate, can't afford it. Leads whose proof can't be opened are removed as **unverifiable** without asking the model at all, and a Teardown failure drops the lead rather than keeping it unchecked. If fewer than 3 survive, the scouts go out again with the Teardown's reasons (up to 2 extra rounds).
4. **3 judges** score every survivor 1–10 on one question each: budget, fit, timing.
5. **12 ballots.** The 8 scouts, the Teardown critic and the 3 judges each cast an independent top-3 ballot — separate calls, no shared context, each seeing the leads in a different shuffled order. A scout that ranks its own lead first has it moved down a place. Ballots are tallied 3/2/1.
6. **Final confidence check.** All 12 are asked: *"would you stake your name on these three paying?"* Any "no" must name the lead and the reason; the Teardown rules on each objection, and a lead it agrees is weak is swapped for the next-highest-voted (up to 3 rounds). Dissent that isn't resolved is shown to the user unedited.
7. **Drafts** for the winners (under 90 words, only facts from the proof). Nothing is posted or sent.

### Why adversarial verification matters when an LLM is sourcing facts

- **A model checking its own work shares its own blind spots.** Asking the scout "are you sure?" mostly gets "yes". Verification has to be a different role with a different objective (break it), different inputs (the fetched page it can check the story against, not just the story), and ideally something that isn't a model at all — hence the URL-provenance rule and the "couldn't open it ⇒ removed" rule are plain code.
- **Fail closed.** Every uncertain path (blocked page, dead link, missing verdict, failed Teardown call) removes the lead. A wrong lead costs the user an embarrassing cold email; a missed lead costs nothing visible.
- **Disagreement is information.** The final check surfaces objections rather than averaging them away.

**What this does *not* prove.** I haven't measured precision/recall — there's no labelled evaluation set yet. The Teardown critic is itself a (cheaper) model reading at most ~1,800 characters of each page, so it can miss evidence or be fooled; sites that block automated requests are removed as unverifiable even when the lead is real; and the 12 voters are the same underlying model in different roles, so their errors are correlated. The provenance rule proves a URL *came from search*, not that the page says what the scout claims — that is the Teardown's job. Treat the output as a short, checked list, not ground truth.

---

## Architecture

The browser is a static Vite single-page app (vanilla ES modules, no framework). It talks to **Supabase directly** for the user's own data (protected by row-level security) and to **Vercel serverless functions** for anything that costs money or needs a secret.

```mermaid
flowchart TB
  B["Browser SPA<br/>(Vite, ES modules)"]
  B -- "sign in, and reads/writes of<br/>the user's own rows (user JWT)" --> SB
  B -- "fetch + Bearer JWT" --> O

  subgraph Vercel["Vercel functions: api/*"]
    direction TB
    O["observed(): request id,<br/>JSON log line, clean 500"] --> R["requireAuth: valid session,<br/>not anonymous, email on allow-list"]
    R --> L["rateLimit: per user, per route"]
    L --> C["response cache"]
    C --> H["route handler"]
  end

  SB[("Supabase<br/>Auth + Postgres<br/>RLS: owner only")]
  R -- "getUser(jwt)" --> SB
  H -- "usage rows, caller's JWT" --> SB
  L -.-> U["Upstash Redis (optional)<br/>rate limits + cache"]
  C -.-> U

  H --> AN["Anthropic API"]
  H --> EX["Google Places / Geocoding / PageSpeed,<br/>Tavily search"]
  H --> SF["safeFetch: SSRF guard"] --> W["Public web<br/>(model-chosen URLs)"]
```

- **Secrets never reach the browser.** Google, Anthropic and Tavily keys exist only in server environment variables; the Supabase anon key is public by design and safe because every table is RLS-gated.
- **One request, one pipeline.** Every `api/` handler is wrapped in `observed()` (request id, one structured JSON log line, `X-Request-Id`, clean 500 on any unhandled error), then `requireAuth`, then a per-user/per-route rate limit, then an optional response cache, then the handler.
- **Cost is tracked.** Each Claude call reports its token usage to a per-request tracker that writes one `api_usage` row using the *caller's own* session (so the same RLS applies); each hunt shows an estimated cost. Prices live in one table in `server/usage.js` and unknown models are shown as "unpriced" instead of guessed.

### Client Hunter pipeline

The browser drives the stages one request at a time (`src/hunter.js` → `POST /api/hunt`, stage by stage), so every call fits a serverless time limit and the user watches progress live.

```mermaid
flowchart TD
  S["8 scouts, in parallel<br/>live web search"] --> P{"Proof URL was in<br/>that scout's search results?<br/>Contact not a phone number?"}
  P -- "no" --> X1["dropped"]
  P -- "yes" --> T["Teardown<br/>server opens proof links<br/>(SSRF-guarded fetch)"]
  T --> O{"Any proof link<br/>opened?"}
  O -- "no" --> X2["removed: unverifiable<br/>(no model call)"]
  O -- "yes" --> TC["Teardown critic reads the<br/>fetched text, tries to break the lead"]
  TC -- "removed (7 reason codes)" --> X3["removed + reason shown"]
  TC -- "kept" --> E{"3 or more<br/>survivors?"}
  E -- "no, extra rounds left<br/>(max 2)" --> S
  E -- "no, rounds used up" --> Z{"Any survivors?"}
  Z -- "no" --> N["No leads found, with the<br/>most common removal reason"]
  Z -- "yes, 1 or 2" --> J
  E -- "yes" --> J["3 judges score survivors:<br/>budget / fit / timing"]
  J --> V["12 independent ballots<br/>top 3 each, shuffled order,<br/>own lead demoted if ranked first"]
  V --> F["Final check, all 12:<br/>stake your name on the top 3?"]
  F -- "unanimous yes" --> D["Drafts for the top 3"]
  F -- "any no" --> R["Teardown rules on each objection"]
  R -- "agrees lead is weak<br/>(max 3 rounds)" --> SW["swap in next-highest lead"] --> F
  R -- "disagrees / rounds used" --> D
```

Every stage returns structured output: the model is forced to answer through a tool whose JSON schema is validated server-side, with one retry that quotes the validation error, instead of parsing free text.

---

## Security and correctness decisions

What the code actually does, including where it falls short.

| Decision | What it really does | Where |
|---|---|---|
| **SSRF protection** | Every URL the server fetches that a model or a business chose (Teardown proof pages, a business's website for socials and the booking scan) goes through `safeFetch`, which runs `assertPublicUrl` first: http/https only, no credentials in the URL, ports 80/443/8080/8443 only, no `localhost`/`.local`/`.internal` names, no private, loopback, link-local, metadata or reserved IP ranges (IPv4 and IPv6, including IPv4-mapped forms). DNS is checked **at connect time** by a lookup function handed to the socket, so the validated address is the address connected to (no resolve-then-fetch rebinding window), and redirects are followed by hand (max 4) with the same checks on every hop. 134 tests cover the address and URL rules. | `server/safeFetch.js` |
| **Proof must come from real search results** | A scout's proof URL is kept only if (after normalising tracking parameters, fragments and trailing slashes) it appears in a `web_search_tool_result` that scout received. Enforced in code after the model answers, so it can't be argued around in a prompt. Tested with a mocked model. | `server/hunter.js` |
| **Size caps and timeouts** | *Page fetches* (`safeFetch`): 8 s deadline, response size capped after decompression (400 KB for the Teardown, 1 MB for site scans). *Third-party API calls*: explicit timeouts on Places (15 s), Geocoding (10 s), Tavily (10 s), PageSpeed (45 s). **Not covered:** those JSON API responses have no size cap, and the Anthropic SDK calls use the SDK's default timeout and retry settings rather than values set here. Vercel's per-function `maxDuration` is the outer bound. | `safeFetch.js`, `placesSearch.js`, `geocode.js`, `siteAudit.js`, `extractSocials.js` |
| **Per-owner row-level security** | Every table (`reps`, `leads`, `events`, `lead_history`, `hunter_settings`, `hunts`, `workspace_settings`, `api_usage`) has RLS on and policies scoped to `owner_id = auth.uid()`; `events` and `lead_history` are scoped through the lead they belong to. Migrations are the source of truth and CI checks the generated `schema.sql` matches them. **Not tested:** the policies themselves aren't exercised by automated tests against a live database. | `supabase/migrations/` |
| **Keys server-side behind an auth gate** | The paid routes (Places, Geocoding, PageSpeed, Claude, Tavily) need a valid Supabase session; anonymous accounts and accounts with no email are refused; the email must be on `LEADGRID_ALLOWED_EMAILS`, and if that variable is unset or blank the check **fails closed** (nobody gets in). 36 tests cover this. | `server/requireAuth.js` |
| **Wrong-business protection for social links** | When searching the web for a business's Instagram/Facebook, a result is accepted only if its title contains **every distinctive word of the business's own name** ("9 Natural Nails & Spa" will not accept a page titled "9 Nails and Spa"). The check also runs the other way: the title's leading name segment may not add distinctive words of its own, so searching for the *shorter* name "9 Nails and Spa" will not accept the longer business's page either (only generic filler like "Clinic"/"Inc" and the city are allowed as extras). Links found on the business's own website are used as-is. | `server/extractSocials.js` |
| **Rate limiting on paid routes** | Per user, per route, with a limit sized to what one call costs (e.g. 15 assistant requests/min, 20 email drafts/40 s, 120 hunt-stage calls/2 min). `429` with `Retry-After`. Backed by Upstash Redis (sliding window) when configured, falling back to a per-instance in-memory token bucket if it isn't or if Redis errors. **In production this is per-instance until Redis is provisioned** (see below). | `server/cache.js` |
| **Output escaping and no inline handlers** | Anything from Google, Tavily, Claude or the database is escaped before it reaches `innerHTML`; links must be http(s); there are no inline `on*=` attributes (events are delegated) and the linter fails the build if one appears. | `src/helpers.js`, `scripts/check-inline-handlers.mjs` |
| **PII-free observability** | Sentry is optional and does nothing without a DSN. Events are built from an allow-list (error class, stack frames, route, request id, opaque user id); request bodies, headers, query strings and console output are never sent; error message text is withheld (only redacted JavaScript engine messages such as "x is not a function" are kept); and logs have no free-text field. A test points the real Sentry SDK at a local server and asserts what goes over the wire. | `server/scrub.js`, `server/observe.js` |

Also: LLM output that drives behaviour (hunt stages, email drafts, review themes) is read through forced tool use plus schema validation rather than regex over prose, and Claude model names are environment configuration, not literals.

**Outreach compliance.** LeadGrid never sends anything. Every generated message ends with a footer (business name, mailing address, unsubscribe line) built in code from your settings, and it refuses to draft without them. A **suppression list** is enforced server-side before any paid call (and fails closed if it can't be read), and an **append-only consent log** records the basis and source for each address. It does not verify consent, receive unsubscribe requests, or police what you send from elsewhere, and it is not legal advice. [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md) lists exactly what it does, what it doesn't, and what to confirm with a real source before sending at volume.

---

## Tech stack

- **Frontend:** Vite, vanilla JavaScript ES modules (no framework), delegated events, hand-written CSS.
- **Backend:** Vercel serverless functions (Node, CommonJS) in `api/`, shared code in `server/`.
- **Data/auth:** Supabase (Postgres, Auth, row-level security), SQL migrations as the schema source of truth.
- **AI:** Anthropic Claude (a stronger model for scouts, rulings and drafts; a cheaper one for the high-volume Teardown, judge and ballot calls; both configurable by environment variable), with server-side web search.
- **Other services:** Google Places / Geocoding / PageSpeed Insights, Tavily, Upstash Redis (optional), Sentry (optional).
- **Quality:** Vitest (570+ tests, including the SSRF guard, the auth gate and the scrubbers), ESLint, GitHub Actions CI on Node 22 (lint, schema check, tests, build), Dependabot.

## What I'd do next

- **Measure the Hunter.** Build a small labelled set of known-good and known-bad leads and report the Teardown's precision/recall, so the claims above are numbers, not design intent.
- **Provision Upstash Redis in production** and test the limiter against it; today it's verified against mocks and an unreachable endpoint only.
- **Close the gaps flagged above:** cap third-party API response sizes and set explicit Anthropic timeouts, and drop the legacy `VITE_GOOGLE_API_KEY` fallback in the server code.
- **Close the compliance gaps** listed in [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md): read the unsubscribe mailbox automatically, and send through an integrated provider so the suppression list covers delivery, not just drafting.
- **Roll back optimistic writes** that fail (a failed save currently shows an error but leaves the UI state ahead of the database).
- **Test the DOM views and RLS** in CI (a jsdom harness exists only as ad-hoc checks, and policies are untested against a real database).

---

## Setup

Setup, credentials, database migrations and deployment are in **[docs/SETUP.md](docs/SETUP.md)**. Quick start:

```bash
npm install
cp .env.example .env.local   # fill in Supabase + API keys; see docs/SETUP.md
npm run dev                  # http://localhost:5173
npm test && npm run lint && npm run build
```

See also [CONTRIBUTING.md](CONTRIBUTING.md) and [tests/README.md](tests/README.md).
