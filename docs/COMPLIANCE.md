# Outreach compliance: what LeadGrid does and doesn't do

> **This is not legal advice**, and nothing in the app makes a message lawful. It records the mechanics
> the app supports so you can see exactly where its help stops. Items marked **CONFIRM** are my
> understanding of Canada's anti-spam law (CASL, *An Act to promote the efficiency and adaptability of
> the Canadian economy by regulating certain activities that discourage reliance on electronic means of
> carrying out commercial activities*), written from memory without checking a source. Verify them
> against the sources listed at the bottom before you send at volume.

LeadGrid **never sends anything.** It drafts text; you copy it, or open it in Gmail / your mail app, and
send it yourself. You are the sender and you are responsible for every message.

## What the app does

1. **Every generated message ends with a footer built from your settings** (Client Hunter → "Who messages
   and emails are written as"): your name and business name, your mailing address, your website if you
   gave one, and an unsubscribe line (`Write to you@… and you will be removed from my list.`, or
   `Unsubscribe here: <link>`). Nothing is hard-coded: change the settings and the footer changes.
   - Applies to the **CRM email drafts** (`server/generateEmail.js`), the **Client Hunter first
     messages** (`server/hunter.js`, draft stage), and the **evidence-backed Outreach Engine**
     (`server/outreachDraft.js`, Phase 7) — all three append the same footer, built the same way,
     after the model answers.
   - The footer is built **in code and appended after the model writes**, so a model cannot omit,
     reword or replace it. The model is told not to write its own address or unsubscribe line.
2. **It refuses to draft without the ingredients.** If your name, business name, mailing address or
   unsubscribe contact is missing, or the unsubscribe contact is neither an email address nor an
   http(s) link, the server returns a 400 naming what to add. This happens before any paid model call.
   Starting a hunt checks the same fields up front, so a hunt is not paid for and then refused at drafting.
3. **Warns if you edit the footer out.** In the CRM drawer, if the email text no longer contains your saved
   address or unsubscribe contact, a warning appears above the send buttons. It warns; it does not block.
4. **Reminds you where you send.** A note beside the send/copy buttons (CRM drawer and Hunter results) says
   you are responsible for complying with anti-spam law and that LeadGrid does not check consent or
   exemptions.
5. **Keeps a minimal history entry** when you open or copy a draft ("Opened outreach in Gmail — subject", plus the consent basis in force at that moment).
6. **A suppression list** (Compliance page). You add addresses, or a whole domain written `@example.com`,
   with a reason (unsubscribed, bounced, complained, asked not to be contacted, manual) and where the request
   came from; there is also a "Do not contact" button in the lead drawer. Entries are **lifted, never
   erased**: lifting needs a note and the entry stays in the history. A database trigger refuses any other
   edit to an existing entry.
   - **Enforced when drafting.** The lead drawer will not draft, and its Open in Gmail / Default mail / Copy
     buttons refuse, for a lead whose email is listed or whose email domain or **website domain** is listed.
     `/api/generate-email` and `/api/outreach-draft` (Phase 7) both check the list themselves, on the server,
     with your own login, **before any paid call**, and the Client Hunter draft stage leaves out any lead
     whose contact email or website is listed (it says so). Attaching a monitoring signal to an outreach draft
     does not change which address is checked or skip the check — the recipient is always resolved from the
     lead's own saved contact details, never from the signal.
   - **It fails closed.** If the list can't be read (migration not applied, network error, timeout) the server
     refuses to draft (503) instead of risking an email to someone who opted out.
7. **A consent log** (per lead, in the drawer; all of it on the Compliance page). Each record says which basis
   you rely on (express, implied: address published, implied: existing relationship, exempt, other), **where
   the address or permission came from (required)**, when it arose and optionally when it lapses. The log is
   **append-only**: the database has no update or delete policy for it, so an entry can't be changed after the
   fact; a correction is a new entry. Records keep the address itself, so deleting a lead doesn't delete the
   evidence. The drawer shows the current basis, flags a **lapsed** one, and warns above the send buttons when
   there is **no** recorded basis. Opening or copying a draft stores the basis in force in that history entry.
8. **CSV export** of both lists (spreadsheet-formula safe), so your proof doesn't live only in this app.
9. The demo deployment uses fictional data and the same footer and lists; it sends nothing.

Covered by `tests/compliance.test.js` (footer), `tests/suppress.test.js` and `tests/suppression-server.test.js`
(matching, server/browser agreement, fail-closed, the real handler), and `tests/consent-migration.test.js`, which
runs the real migrations in an in-memory Postgres and checks the constraints, the append-only and lift-only
rules, and row-level security between two users.

**One-time setup:** the tables come from the migration `20261206050000_consent_suppression.sql`. Until it is
applied to your database the Compliance page says so and the server refuses to draft emails.

## What the app does **not** do

- **The consent log is a record of what you tell it, not proof or a check.** It doesn't verify that the
  source you wrote exists, that the basis you chose is valid, or that you may rely on it. It does not decide
  whether implied consent applies, whether a message is exempt, or whether it is relevant to the recipient's
  role. Finding a business or an address (Finder, Client Hunter) is not consent, and nothing is logged
  automatically. A lead with no record is still draftable; it only gets a warning.
- **It does not receive unsubscribe requests.** The footer tells people how to opt out, but the request goes to
  *your* mailbox or page. You must read it and add the person to the suppression list; nothing does that for
  you, and nothing monitors the mailbox.
- **Suppression is enforced only where LeadGrid drafts or opens a message.** LeadGrid doesn't send mail, so
  it cannot stop you pasting a draft elsewhere, typing an address into Gmail, or using another tool. A lead
  with **no email address** can't be checked, and neither can an address you type in the mail window. Contact
  *forms* are checked only by the website's domain.
- **Matching is exact.** `a@x.com` does not also match `a+tag@x.com`, dotted Gmail variants, other mailboxes
  at the same person's other domains, or sub-domains (`@x.com` does not cover `mail.x.com`). Add what you
  need. A lifted entry stops blocking immediately.
- **The lists are per login.** They belong to the account you sign in with; another account (or another
  tool) has its own lists.
- **It cannot tell that your unsubscribe address or link works**, is monitored, or stays valid. It only
  checks the format.
- **It does not validate your mailing address** (only that something is there).
- **No recipient-jurisdiction logic.** The same footer is used for every recipient; other countries
  (for example the US, UK, EU) have their own rules that differ.
- **Subject lines and content are not policed.** The prompts tell the model not to invent facts or claim
  results, but nothing checks that a subject or body is not misleading, and you can edit the text freely.
- **It does not control what you send from.** Your sending domain, headers, and email provider settings are
  outside the app.
- **No phone number is added.** The footer carries name, business, mailing address, website (optional) and
  the unsubscribe contact; see item 2 under "Confirm" on whether that is enough contact information.
- **No record of what was sent.** The app does not know whether you actually sent a draft; the history only notes that you opened or copied one.

## Confirm with a real source before sending at volume

1. **Consent basis (the big one).** Do you have express consent, or implied consent, or an exemption for
   each recipient? **CONFIRM** what counts as implied consent for business-to-business cold outreach, in
   particular the rules around an address being "conspicuously published" with no "do not send" statement
   and a message *relevant to the recipient's business role*. This decides whether cold outreach to
   addresses found on websites is permitted at all, and the app does nothing to answer it.
2. **Required identification content.** **CONFIRM** exactly what must appear: I believe the sender's name
   and on whose behalf the message is sent, a mailing address, and at least one more contact method
   (phone, email or web address), with the mailing address valid for a minimum period after sending. Check
   that your footer (and your own sending address) satisfies the "one more contact" requirement.
3. **Unsubscribe rules.** **CONFIRM** the required mechanism (I believe it must be usable by the same
   electronic means, clearly set out, free to the recipient), how long it must keep working after the
   message (I recall 60 days), and how fast you must act on a request (I recall 10 business days). Set up
   the mailbox or page the footer points to, and a process for honouring requests.
4. **Penalties and who is liable** (I recall very large maximums, including personal and director
   liability). **CONFIRM** so you know the stakes.
5. **Privacy law on the data itself.** Collecting and storing names and email addresses of people found
   online (leads, Hunter contacts, review-author names kept in lead notes) may engage privacy law such as
   PIPEDA. **CONFIRM** your obligations on collection, retention and deletion.
6. **Recipients outside Canada.** **CONFIRM** the rules where they are before emailing them.
7. **Your audit trail.** The consent log and suppression list help, but **CONFIRM** what a regulator would
   expect you to be able to show (what evidence of consent, for how long you must keep it) and where you will
   keep a copy outside LeadGrid (use the CSV export).
8. **Honouring unsubscribes in time.** Set up a routine to read the unsubscribe mailbox and add people to the
   list. **CONFIRM** the deadline.

## Where to check

- Canada's anti-spam legislation (CASL) text and regulations: Justice Laws website (laws-lois.justice.gc.ca).
- The regulator's guidance for businesses, including the identification and unsubscribe requirements and
  the consent rules: the CRTC (crtc.gc.ca) CASL pages; also the Competition Bureau and the Office of the
  Privacy Commissioner of Canada for their parts of the regime.
- A lawyer who practises in this area, before you scale up.
