# HoloVault cloud schema

Optional private sync target for one owner. Nothing in this folder is secret: no keys, no
project reference, no passwords. Keep it that way.

- `config.jsonc` local stack and auth settings: public signup off, anonymous sign-in off,
  email and password sign-in on. Realtime, Studio, Edge Functions and analytics are off.
- `migrations/` tables `vault_items` and `vault_photos`, owner-only RLS, the push functions,
  budgets, and the private `vault` bucket with its object policies.
- `tests/` pgTAP checks for privileges, policies, triggers and budgets.
- `../test/cloud/security.mjs` end-to-end checks over HTTP with two throwaway users.

## Run locally (Docker, free)

```sh
npx supabase start                 # first start pulls images
npx supabase db reset              # rebuild from migrations
npx supabase test db               # pgTAP
node test/cloud/security.mjs       # REST, storage and auth checks
npx supabase stop
```

The security suite creates two users named `hv-sec-…`, makes one the owner, and deletes
everything it created. It refuses to run where an owner is already registered unless
`ALLOW_OWNER_RESET=1`, and then restores that owner afterwards.

## Rules the schema enforces

- Only the account listed in `private.owner` can read or write. Any other signed-in account
  gets nothing, in tables and in storage.
- Rows are tombstoned (`deleted = true`), never hard-deleted through the API.
- The server assigns `rev`. Pull with `rev=gt.<cursor>&order=rev.asc`.
- Budgets live in `private.limits`. The push functions answer `over_budget`; direct writes
  that slip past them fail with SQLSTATE `VB001`.
- Objects are `vault/<owner uid>/<photo id>.jpg`, JPEG only, 3 MiB at most, upload only for a
  registered photo row, no overwrite.
