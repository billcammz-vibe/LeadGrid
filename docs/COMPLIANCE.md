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
   - Applies to the **CRM email drafts** (`server/generateEmail.js`) and the **Client Hunter first
     messages** (`server/hunter.js`, draft stage).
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
5. **Keeps a minimal history entry** when you open or copy a draft ("Opened outreach in Gmail — subject").
6. The demo deployment uses fictional data and the same footer format; it sends nothing.

Covered by `tests/compliance.test.js` (footer content, ordering, injection of newlines, refusal before any
paid call, demo/real footer parity).

## What the app does **not** do

- **No consent tracking.** It does not record whether you have express or implied consent for any
  recipient, how you obtained their address, or when. If a regulator asks you to prove consent, nothing in
  LeadGrid is that record. The Finder and Client Hunter surface businesses from Google Places and the open
  web; finding a business or an address is not consent.
- **No exemption or relevance checks.** It does not decide whether a message qualifies as exempt,
  whether implied consent applies, or whether your message is relevant to the recipient's role.
- **No unsubscribe processing and no suppression list.** The footer *tells* people how to opt out; the app
  does not receive, store, or honour the request. If someone writes to the address you configured, **you**
  must remove them and must not draft or send to them again. LeadGrid will happily draft another message
  to the same lead.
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
- **No records of what was sent.** The app does not know whether you actually sent a draft.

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
7. **Your own audit trail.** Decide where you will keep proof of consent and of each unsubscribe; LeadGrid
   does not.

## Where to check

- Canada's anti-spam legislation (CASL) text and regulations: Justice Laws website (laws-lois.justice.gc.ca).
- The regulator's guidance for businesses, including the identification and unsubscribe requirements and
  the consent rules: the CRTC (crtc.gc.ca) CASL pages; also the Competition Bureau and the Office of the
  Privacy Commissioner of Canada for their parts of the regime.
- A lawyer who practises in this area, before you scale up.
