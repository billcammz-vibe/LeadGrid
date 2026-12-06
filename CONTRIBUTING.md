# Contributing

Solo project, but worked like a team one.

## Setup
See the [README](README.md) for env vars and Supabase setup. Then `npm ci && npm run dev`.

## Before you push
CI runs exactly these, so run them locally first:

```
npm run lint    # eslint + "no inline on* handlers" check
npm run schema:check  # schema.sql matches the migrations
npm test        # Vitest (tests/README.md explains the approach)
npm run build
```

## Workflow
- Branch off `master` (`feature/…`, `fix/…`); open a PR; CI must be green; merge with `--no-ff`.
- Small, single-purpose commits with a message that says *why*.
- A bug fix comes with a test that fails without the fix.

## Conventions
- **Events:** no inline `onclick=`/`on*=` attributes. Use `data-action` / `data-id` with `delegate()` from `src/actions.js` (lint enforces this).
- **Database:** `supabase/migrations/` is the source of truth. Never edit `supabase/schema.sql` by hand; regenerate it with `npm run schema` (`npm run schema:check` verifies it). Migrations are applied deliberately, never as a side effect of a merge.
- **Server code** that fetches a user-supplied URL must go through `server/safeFetch.js`. Paid API routes must call `rateLimit` and `requireAuth`.
- **Claude output** is read through forced tool use + a schema, not regex over text. Model names come from env vars (`server/config.js`), never literals.
- **Secrets** stay out of the repo: `.env.local` is gitignored, `.env.example` lists every variable.
- **API handlers** are wrapped in `observed('<route>', …)` from `server/observe.js`; set `req.obs.userId` after auth and call `req.obs.fail(err)` for 5xx. Never log or report request bodies, lead data or error messages (the logger and Sentry scrubbers are allow-lists on purpose; `tests/observe.test.js` checks what really goes over the wire).
