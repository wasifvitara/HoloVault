# HoloVault cloud backend, version 2

An optional, end-to-end encrypted cloud copy of one owner's vault. The phone's database is the
source of truth. The server holds ciphertext and cannot check content, only shape and size.

Apart from that copy, and usable without it, it can ask Claude to read a photo of a card, so that the
owner's Anthropic key never has to be on the phone. Section 8 has all of that. A photo passes through
in readable form then, and nothing about it is kept.

Nothing in this folder is secret: no keys, no project reference, no passwords. Keep it that way.

This file is the contract for the app.

- `config.jsonc` configures the local stack only.
- `cloud/supabase/config.jsonc` holds only the hardening keys. It is the one that goes to hosted.
- `migrations/` has the schema, then fixes to it. A file that has been applied to hosted is never
  edited; add another one.
- `functions/` has the Edge Function `ask-claude`, and in `_shared/` what it has in common with the app.
- `tests/` has the pgTAP checks. `../test/cloud/` has the end-to-end checks over HTTP: `security.mjs`
  for the vault, `claude.mjs` for `ask-claude`.

## 1. Requests

| Purpose | Request |
| --- | --- |
| Sign in | `POST /auth/v1/token?grant_type=password`, body `{"email","password"}` |
| Refresh | `POST /auth/v1/token?grant_type=refresh_token`, body `{"refresh_token"}` |
| Sign out | `POST /auth/v1/logout?scope=local` |
| Call a function | `POST /rest/v1/rpc/<name>`, JSON body with **every** parameter named, nulls included |
| Upload | `POST /storage/v1/object/vault/<uid>/<epoch>/<photo id>`, raw bytes |
| Download | `GET /storage/v1/object/authenticated/vault/<uid>/<epoch>/<photo id>` |
| Delete objects | `DELETE /storage/v1/object/vault`, body `{"prefixes":["<uid>/<epoch>/<photo id>", ...]}` |
| List objects | `POST /storage/v1/object/list/vault`, body `{"prefix":"<uid>/<epoch>","limit":100,"offset":0}` |

Headers: `apikey: <publishable key>` on everything, plus `Authorization: Bearer <access token>` on
everything except sign-in and refresh. The app must never contain the secret key.
Access tokens last one hour. Each refresh returns a new refresh token; store it at once.

`<uid>` is the signed-in user's id (`user.id` in the sign-in response), in lowercase. `<epoch>` is the
epoch this phone is bound to (section 2), exactly as the server returned it.

No signed-in session, the owner's included, can read or write the tables directly. The functions are
the only way in for the app.

**A signed-out session ends at once.** An access token stays valid until it expires, up to an hour after
its session was signed out, so every function the app may call, and Storage, also looks whether the
session still exists. The functions then answer HTTP 401 with `PT401`, and Storage 403 `AccessDenied`. Both
mean the same to a client as an expired token: refresh once, then sign in again. Two things are outside
this: a request that had already passed the check when the session ended is finished, and the hosted
download cache can replay an object that the same token has fetched before (section 7).

The **secret (service role) key** is an administrator's key, not a session. It can read every vault
table, set the owner, and read and delete stored objects. What it reads is still ciphertext, but it
must never leave the developer's machine: not in the app, not in a commit, not in a chat.

There is one exception, and it is the platform's. Supabase gives every Edge Function of a project that
project's secret key, whether the function wants it or not. Here that is `ask-claude` (section 8), the only
code besides the developer's own that holds it. It uses the key for the project's own Auth and two
database functions, and never sends it to the phone or to Anthropic. It also means that whoever can
deploy a function to this project can do all that the key can, so guard that access as the key itself.

## 2. Terms

**Epoch.** A UUID naming this incarnation of the cloud vault. Get it from `vault_open` or
`vault_init` and pass it as `p_epoch` to every other function. If it is null or does not match, the
function does nothing and answers `{"status":"epoch","epoch":<current epoch, or null if there is no vault>}`.
On that answer, stop syncing, drop the saved cursor and all saved revs, call `vault_open`, and
decide again. Never just swap in the new epoch and carry on: the cloud was reset, perhaps with
another passphrase.

**Rev.** A positive 64-bit integer the server assigns on every write. Items and photos share one
sequence, so gaps are normal. Revs only rise, including across a reset, and one owner's writes
become visible in rev order, so a `rev > cursor` pull never skips a row.

**Ids.** Items and photos: `^[A-Za-z0-9_-]{1,64}$`. Case matters. Ids are visible to the server, so
use random ones.

**Envelope.** Every item's `data`, tombstones included, is an object with exactly these keys:

```json
{ "v": 1, "n": "<nonce text>", "c": "<ciphertext text>" }
```

`v` is a number; `n` and `c` are strings. Nothing else is allowed. The server's `deleted` flag is a
budgeting hint and is not authenticated. Put the real deletion state, and the item id, inside what
the encryption authenticates, and trust only that.

**Item payload.** What the phone seals inside `data`. The server never sees it, so this is an agreement
between versions of the app:

```json
{ "v": 1, "r": 7, "t": 1767052800000, "d": { "id": "...", "photoIds": ["..."] }, "p": { "<photo id>": "<sha256>" } }
```

- `v`: format number, now 1. Raise it for any change an older app must not write over.
- `r`: the item's own revision, raised by the phone on every change. It is what detects a rollback,
  because the server's `rev` is not authenticated.
- `t`: when it was sealed, in milliseconds.
- `d`: the item, or null for a deletion. `d.id` must be the row's id.
- `p`: the SHA-256 of each unencrypted photo, with exactly the ids in `d.photoIds`. Empty for a deletion.

The same `v` in the envelope is the format of the envelope itself. A reader must not judge an envelope
with a higher number, or with more ciphertext than its own version seals (32784 bytes, tag included),
as damaged: it needs a newer version too.

A reader leaves the row alone, as "needs a newer version", if `v` is higher than it knows, if there is
any field it does not know at any level, or if a photo id is listed twice. Dropping an unknown field
instead would erase it for every phone the next time the item was written back.

**Size of an envelope.** Limits count the UTF-8 bytes of PostgreSQL's JSON text, which has a space
after each `:` and `,`. For ASCII base64 values that need no escaping, that is the length of compact
JSON plus 5.

## 3. Functions

A completed call is HTTP 200 with the JSON below, including refusals such as `conflict` and
`over_budget`. Always branch on `status`. Other HTTP codes are in section 6.

### `vault_open()`

```json
{
  "epoch": "uuid or null", "kdf": {"name": "...", "salt": "...", "iterations": 600000}, "key_check": "...",
  "usage": {"items": 0, "item_rows": 0, "photos": 0, "photo_rows": 0, "photo_bytes": 0,
            "photo_budget": 838860800, "max_items": 5000, "max_rows": 20000},
  "limits": {"photo_bytes": 838860800, "max_items": 5000, "max_item_bytes": 49152,
             "max_tombstone_bytes": 1024, "max_photo_bytes": 3145728, "max_rows": 20000}
}
```

There is no `status` key. `epoch`, `kdf` and `key_check` are all null when there is no vault yet.

### `vault_init(p_kdf jsonb, p_key_check text)`

Creates the vault if there is none.

- `p_kdf`: exactly `name` (`"PBKDF2-SHA256"`), `salt` (string, 1 to 64 characters) and `iterations`
  (integer, 100000 to 10000000). Extra keys are refused.
- `p_key_check`: 1 to 200 characters.

| Answer | Meaning |
| --- | --- |
| `{"status":"ok","epoch"}` | Created. |
| `{"status":"exists","epoch","kdf","key_check"}` | Already there, unchanged. Derive the key from the returned `kdf` and verify it with `key_check`. |

Invalid input: SQLSTATE `22023`. If a reply is lost, call it again: `exists` with your own `kdf` and
`key_check` means the first call worked.

### `push_item(p_id text, p_base_rev bigint, p_data jsonb, p_deleted boolean, p_epoch uuid)`

`p_base_rev` is the rev this change was based on, or null for an item never synced. `p_data` is
always required. Checks run in this order:

| Answer | Meaning |
| --- | --- |
| `{"status":"epoch","epoch"}` | See Epoch. |
| SQLSTATE `22023` | Bad id, null `p_deleted`, or `p_data` is not an envelope. |
| `{"status":"over_budget","reason":"item_size"}` | Envelope over `max_item_bytes`, or `max_tombstone_bytes` when `p_deleted`. |
| `{"status":"ok","rev":null}` | `p_deleted` for an id that has no row. Nothing to delete, and no row is created. |
| `{"status":"ok","rev"}` | The stored row already equals this request though `p_base_rev` is stale. Nothing written. |
| `{"status":"conflict","rev","data","deleted"}` | Stale `p_base_rev`. Nothing written; the stored row is returned. |
| `{"status":"over_budget","reason":"items"}` | A new or revived live item would exceed `max_items`. |
| `{"status":"over_budget","reason":"rows"}` | A new row would exceed `max_rows`, which counts tombstones too. |
| `{"status":"ok","rev"}` | Written, with its new rev. |

- To retry after a lost reply, resend the **same bytes**. Do not encrypt again: a new nonce makes a
  different envelope, which returns `conflict`.
- After a conflict, decrypt and merge, then push with `p_base_rev` set to the returned `rev`.
- A tombstone can be revived by pushing a live envelope at the tombstone's rev.
- If the id has no row, a live write is an insert whatever `p_base_rev` says.
- With a matching `p_base_rev` the row is always written and gets a new rev, even if nothing changed.

### `pull_items(p_after bigint, p_limit integer, p_epoch uuid)`

`{"status":"ok","rows":[{"id","rev","data","deleted"}, ...],"more":true|false}` or `epoch`.

Rows with `rev > p_after`, in ascending rev order, tombstones included. `p_limit` is clamped to 1 to
500. Null `p_after` means 0 and null `p_limit` means 500. Store each page and the cursor (the last
row's `rev`) in one local transaction, and repeat while `more` is true. An empty page leaves the
cursor as it was. An item that changes while you page may appear again with a higher rev; the later
one wins. Your own pushes come back too.

A page can approach 25 MB if every item is at the size limit. Use a smaller `p_limit`, such as 100.

### `push_photo(p_id text, p_bytes integer, p_sha256 text, p_deleted boolean, p_epoch uuid)`

`p_bytes` and `p_sha256` (64 lowercase hex characters) describe the **encrypted** object exactly as
it will be uploaded.

Registering, `p_deleted = false`, in order:

| Answer | Meaning |
| --- | --- |
| `{"status":"epoch","epoch"}` | See Epoch. |
| SQLSTATE `22023` | Bad id or null `p_deleted`. |
| `{"status":"over_budget","reason":"photo_size"}` | `p_bytes` is null, below 1, or above `max_photo_bytes`. |
| SQLSTATE `22023` | Bad `p_sha256`. |
| `{"status":"ok","rev","uploaded"}` | Already registered with the same values. Nothing written. |
| `{"status":"conflict","bytes","sha256","uploaded"}` | The id is live with other values. Use a new id for new content. |
| `{"status":"object_exists"}` | An object is at this path with no live row. Delete it, then retry. |
| `{"status":"over_budget","reason":"photo_bytes"}` | See section 5. |
| `{"status":"over_budget","reason":"rows"}` | A new row would exceed `max_rows`. Reviving a tombstone adds no row. |
| `{"status":"ok","rev","uploaded":false}` | Registered. Upload now. |

Tombstoning, `p_deleted = true`. `p_bytes` and `p_sha256` are ignored; send null.

| Answer | Meaning |
| --- | --- |
| `{"status":"epoch","epoch"}` / SQLSTATE `22023` | As above. |
| `{"status":"ok","rev":null}` | No such photo. No row is created. |
| `{"status":"object_exists"}` | Delete the object through Storage first. |
| `{"status":"ok","rev"}` | Tombstoned, or it already was (same rev). |

### `mark_photo_uploaded(p_id text, p_epoch uuid)`

| Answer | Meaning |
| --- | --- |
| `{"status":"epoch","epoch"}` | See Epoch. |
| `{"status":"missing"}` | No live row for this id, or no object at its path. |
| `{"status":"invalid_object"}` | The stored size is unknown, zero, or above `max_photo_bytes`. Delete the object and upload again. |
| `{"status":"ok","rev","bytes"}` | Confirmed. `bytes` is the real stored size. Safe to repeat. |

If `bytes` is not the size you uploaded, delete the object, tombstone, and start again. The server
does not check `sha256`; verify it, and the authentication tag, after every download.

### `photo_status(p_ids text[], p_epoch uuid)`

`{"status":"ok","rows":[{"id","uploaded","deleted","bytes","sha256"}, ...]}` or `epoch`. Rows are in
id order and unknown ids are left out. Null or more than 500 ids: SQLSTATE `22023`.

`uploaded: true` means the upload was confirmed. If someone later deleted the object without
tombstoning, it stays true and the download returns not found.

Confirmed photos are not listed by any function. Keep each item's photo ids inside its encrypted data.

### `pending_photos(p_after text, p_limit integer, p_epoch uuid)`

`{"status":"ok","rows":[{"id","bytes","sha256","age"}, ...],"more":true|false}` or `epoch`.

Photos that are registered but not confirmed. Each one reserves `max_photo_bytes` of the budget until
it is confirmed or tombstoned, so one left behind by a lost phone would hold that space for ever.

Rows are in id order, with ids greater than `p_after`; null means from the start. Page with the last
row's `id` while `more` is true. The order is the database's text order, so do not compare ids
yourself. To be sure of moving forward, refuse an id that has already come up and limit the pages. `p_limit` is clamped to 1 to 500, and null means 500. `bytes` and `sha256` are the
registered values. `age` is the whole seconds since the row last changed.

- If this phone holds the image and one of its items lists the id, upload it (section 4).
- If this phone has a deletion of its own waiting for the id, leave it: that has its own time (section 4).
- If no item lists the id and `age` is over 24 hours, tombstone it with `push_photo`. On
  `object_exists`, check that `photo_status` still says it is not uploaded, then follow Delete in
  section 4.
- Leave anything else alone: another phone may be uploading it now. A photo tombstoned too soon is
  not lost, because the phone that holds it can register it again.

### `vault_usage(p_epoch uuid)`

`{"status":"ok","items","item_rows","photos","photo_rows","photo_bytes","photo_budget","max_items","max_rows"}`
or `epoch`. `items` and `photos` count live rows; the `_rows` figures include tombstones.
`photo_bytes` is the accounted figure from section 5, not a sum of real sizes.

### `vault_reset(p_epoch uuid)`

For a forgotten passphrase. It permanently deletes the cloud copy.

| Answer | Meaning |
| --- | --- |
| `{"status":"epoch","epoch"}` | Wrong epoch. `"epoch":null` on a retry means the reset already happened. |
| `{"status":"objects_exist","count"}` | Objects remain in the current epoch's folder. Nothing deleted. |
| `{"status":"ok"}` | All items, photo rows and key parameters are gone. Call `vault_init` for a new epoch. |

### `admin_set_owner(p_uid uuid)` and `admin_get_owner()`

Secret key only, never from the app. `admin_set_owner` returns `{"status":"ok","owner"}`, and null
clears the owner. `admin_get_owner` returns the uid as a JSON string, or null. Rotation does not move
or delete the previous owner's data, and that account loses access at once, even with a valid token.
The one exception is the hosted download cache (section 7): objects the previous owner's token has
already fetched can still be answered from it until the cache entry or the token expires.

`admin_set_owner` waits for the outgoing owner's writes in progress. Once it returns, none of that
account's function calls or uploads can commit, including any that had already been let in.

Deleting the auth user deletes its rows, but not its storage objects; remove those first.

## 4. Photos and Storage

Bucket `vault`, private. The object name is `<uid>/<epoch>/<photo id>`: three parts, no extension. The
account and the photo ids survive a reset, so the epoch in the name is what keeps a phone that has
missed one away from the new vault's photos: every name it can build is in the old folder.

An object can be created only in the caller's own folder, under the current epoch, for a photo waiting
for its upload. Reading and deleting work in the caller's own folder under any epoch, so leftovers can
be cleaned up. The functions look only at the current epoch's folder.

The content type must be `application/octet-stream` and the size at most 3145728 bytes, encryption
overhead included. Objects are immutable. New content needs a new photo id, or a delete, tombstone
and register cycle.

### Upload

1. Encrypt. Keep the exact bytes until step 4 succeeds, so a retry sends the same thing.
2. `push_photo(id, bytes, sha256, false, epoch)`. If it answers `uploaded: true`, stop: it is done.
   - `conflict` with `uploaded: false`: an attempt nobody finished. Delete, tombstone and register again.
   - `conflict` with `uploaded: true`: a different photo is stored under this id, and an item may rely
     on it. Do not delete it. Keep this one on the phone and tell the owner.
3. `POST` the bytes with `Content-Type: application/octet-stream`. Do not send `x-upsert`.
   - 409 `KeyAlreadyExists`: an earlier attempt landed. Go to step 4.
   - 403: no live pending row. Another request may have confirmed or tombstoned it. Check `photo_status`.
4. `mark_photo_uploaded(id, epoch)`. On `missing`, go back to step 3. On `invalid_object`, delete the
   object and go back to step 3.
5. Only then push the item that refers to the photo, so other devices never see a dangling reference.

After a crash, start again from step 2. Every step can be repeated.

### Delete

1. Push the item without the photo, or its tombstone.
2. Delete the object through Storage. A name that is already gone is not an error in the
   `prefixes` form. Keep to 100 names per request.
3. `push_photo(id, null, null, true, epoch)`. On `object_exists`, go back to step 2.

If you stop between 2 and 3, the row still counts towards the budget and refuses new uploads until
step 3 is done. A tombstoned id can be registered again.

The app waits 30 days between steps 1 and 2. Another phone may have edited the item before it had
received the photo: then the item comes back, and the object is still there to download. If the item
returns within that time the photo's deletion is dropped, so pull once more just before deleting. When
the photo budget is full, waiting deletions go early: the oldest first, and only until the photos that
were refused fit. A photo that is already registered is still uploaded then, since it holds its space. A phone that disconnects forgets its waiting deletions, so those photos stay until a reset or
until another phone removes them.

### Reset

A reset is pinned to one epoch: the one the owner was shown when they confirmed. Save the owner id and
that epoch durably before deleting anything, and use the same epoch for every retry.

1. List `<uid>/<epoch>` with `limit` 100 and `offset` 0.
2. Call `vault_open` **immediately before deleting any object**, for every batch.
   - The same epoch: delete what the list returned and go back to step 1. If it was empty, go on.
   - Another epoch: the cloud was replaced. Stop, delete nothing more, and tell the owner.
   - Null, on a retry: the reset already happened. Finish and report success.
3. `vault_reset(epoch)`. On `objects_exist`, go back to step 1. On `epoch` with a value, stop.
4. Forget the saved reset, the old cursor, revs and epoch. `vault_init` with new parameters starts
   again.

### What Storage refuses

Uploading without a live pending row, into another folder or epoch, over an existing object, with another
content type or over the size limit. Overwrite, upsert onto an existing object, and move are refused.
Signed upload URLs, resumable uploads and copies can at most fill a row that is waiting for an
upload. The client does not need them and must not use them.

Two database triggers, `holovault_guard_insert` and `holovault_guard_update` on `storage.objects`,
recheck this when an object is committed. The policies alone are not enough, because Storage writes
the final row with row level security bypassed.

## 5. Budgets

| Limit | Default | Applies to |
| --- | --- | --- |
| `max_items` | 5000 | live items |
| `max_rows` | 20000 | rows in each table, tombstones included |
| `max_item_bytes` | 49152 | live envelope |
| `max_tombstone_bytes` | 1024 | deleted envelope |
| `max_photo_bytes` | 3145728 | one encrypted photo |
| `photo_bytes` | 838860800 | all photos, as accounted below |

Accounted photo bytes add up, for each live photo row, the real size once confirmed and
`max_photo_bytes` until then. Registering needs room for another `max_photo_bytes`. So a photo can be
refused while up to 3 MiB appears free, and unconfirmed uploads use up room quickly. Confirm each
upload before registering many more, and reclaim abandoned ones with `pending_photos`.

`over_budget` is not worth retrying until something is deleted. Pause that kind of sync and tell the
user. Editing a live item, and tombstoning an existing item, still work at `max_items` and `max_rows`.
Tombstones are never purged, except by `vault_reset`.

## 6. Errors

### Functions

Body: `{"code","message","details","hint"}`. Branch on the HTTP status and `code`, never on the message.

| HTTP | `code` | Meaning and action |
| --- | --- | --- |
| 400 | `22023` | Invalid argument. A client bug; do not retry. |
| 400 | `22P02`, `22P05`, `22003` | A value does not fit its type: a malformed UUID, a `\u0000` in a string, a number out of range. Do not retry. |
| 401 | `PGRST303` | Token expired. Refresh once, then retry. |
| 401 | `PGRST301` | Token invalid. Sign in again. |
| 401 | `42501` | No user token was sent. |
| 401 | `PT401` | The session has ended, though its token has not expired. Refresh once, then sign in again. |
| 403 | `42501` | Signed in, but not the registered owner, or not a client function. Stop syncing. |
| 404 | `PGRST202` | No function takes these parameter names. A parameter is missing or misspelt. |

### Storage

The local stack answers most errors as **HTTP 400**, with the real status as a string in the body:

```json
{ "statusCode": "403", "error": "Unauthorized", "message": "...", "code": "AccessDenied" }
```

On a Storage request answered with HTTP 400, use `statusCode` from the body when it is present.
Otherwise, and for every other service, use the HTTP status. Do not depend on `error` or `message`.

| Status | `code` | Meaning |
| --- | --- | --- |
| 403 | `AccessDenied` | Not allowed. Also returned for an **expired or invalid token**, and for one whose session has ended, so refresh once before treating it as final. |
| 404 | `NoSuchKey` | No such object, or not visible to this account. |
| 409 | `KeyAlreadyExists` | An object is already there. |
| 413 | `EntityTooLarge` | Over 3 MiB. |
| 415 | `InvalidMimeType` | Not `application/octet-stream`. |

### Auth

Body: `{"code","error_code","msg"}`. Wrong password: 400 `invalid_credentials`. Signup: 422
`signup_disabled`. Anonymous sign-in: 422 `anonymous_provider_disabled`.

Read `error_code` first: `code` can be just the HTTP status. When a refresh fails, only
`refresh_token_not_found`, `refresh_token_already_used`, `session_not_found`, `session_expired` and
`user_banned` end the session, and only with HTTP 400, 401 or 403. Keep it after anything else, and try
again later.

### Retrying

Network failures, 429 and 5xx: retry the same request with exponential backoff. Every sequence above
is safe to repeat. Honour `Retry-After`, in seconds or as a date, up to an hour, also when sync is
being set up or turned on again.

## 7. Local stack and hosted Supabase

The functions and Storage rules behave the same on the local stack and on a hosted project: the
migrations apply as written (the migration role has BYPASSRLS and may create the policies and
triggers on `storage.objects`), and `security.mjs` passes against both. What differs:

- **Hosted downloads go through an edge cache.** It is keyed by URL and access token and replays
  the last answer for that pair, a success or a refusal, for a while after the object or the
  caller's access has changed. It never serves one token's object to another token. Three rules
  follow for a client:
  1. Add a unique query string to every object download (Storage ignores unknown parameters), so
     the answer comes from the server and not the cache. Without it a phone that asked for a photo
     before it was uploaded can keep receiving the cached refusal afterwards.
  2. Never treat a successful download as proof that an object still exists. Decide existence and
     upload state only from `photo_status`, `push_photo` and `mark_photo_uploaded`.
  3. Accept downloaded bytes only after they authenticate under the vault keys.
- Hosted Storage answers refusals as HTTP 400 with the real status in the body, as the local stack
  does. Handle a plain HTTP status as well, in case that changes.
- Hosted access tokens may be signed with a different algorithm. The client should not parse or
  verify them.
- Hosted has request rate limits (429). On the Free plan it also pauses inactive projects and can
  answer 402 when the organisation is over quota. Treat all of these as "cloud unavailable" and keep
  working from the phone.
- `security.mjs` needs `SUPABASE_DB_URL` for the budget and lock cases, and skips them without it.
  It cannot mint an expired token for a hosted project, so that one case runs locally only.

Hosted auth settings come from `cloud/supabase/config.jsonc`, pushed with `--workdir supabase/cloud`.
Never push `config.jsonc` from this folder.

## 8. Ask Claude

`POST /functions/v1/ask-claude` sends one photo of a card to Anthropic with a key that only this project
has, and answers with what Claude read. It works for the registered owner, whether or not there is a
vault, and does not touch one.

Headers: `apikey`, `Authorization: Bearer <access token>` and `content-type: application/json`. The body
has exactly three names:

```json
{ "model": "claude-opus-5-6", "image": "<base64 of one JPEG>", "asked": 1 }
```

`model` is one of the three in `functions/_shared/card.js`. `image` is 256 to 5,000,000 characters.
`asked` is the version of the instructions the app was built with (`ASKED` in the same file). The
instructions, the answer's schema, the limits and the prices are the server's own, and a request cannot
change them.

| HTTP | Body | Meaning |
| --- | --- | --- |
| 401 | `{"error":"unauthorized"}` | No valid session. Refresh once, then sign in again. |
| 403 | `{"error":"not_owner"}` | Signed in, but not the registered owner. |
| 400 | `{"error":"bad_request"}` | Not the three names, a wrong type, another model, not base64, or not a whole JPEG by its first and last bytes and its length. |
| 405 | `{"error":"method"}` | Not a `POST`. |
| 409 | `{"error":"version","asked"}` | The app's instructions are not the server's. `asked` is the server's. |
| 413 | `{"error":"too_large"}` | The image is over the limit. |
| 503 | `{"error":"server"}` | The project's own Auth or database did not answer, so nothing was sent. |
| 200 | `{"status":"ok","model","output","state"}` | `output` is the JSON object Claude gave, unchanged and unchecked. `model` is the model that answered. |
| 200 | `{"status":"refusal" or "cut" or "schema" or "stopped","state"}` | Claude answered, but declined, was cut short, did not keep to the schema, or stopped for another reason. Counted at its cost. |
| 200 | `{"status":"anthropic","code","type","message","state"}` | Anthropic answered with an error: its HTTP status, its type, and its message if nothing in that could be part of a key. |
| 200 | `{"status":"failed","state"}` | No complete answer from Anthropic within 60 seconds. What was set aside stays counted. |
| 200 | `{"status":"budget" or "busy" or "slow_down","state"}` | Nothing was sent: too little of the budget is left for this model, another request is under way, or there were 60 in the last 5 minutes. |
| 200 | `{"status":"unavailable"}` | No usable Anthropic key is set on the server. Nothing was sent. |

Any other 5xx comes from the platform itself, for instance when a worker is stopped. Money may have been
set aside by then, so ask `claude_state` and do not repeat the request without the owner.

`state` is `{"month":"2027-01","spent":0,"requests":0,"budget":5000000000}`. Money is in whole
nano-dollars (1e-9 US dollars), and the month is UTC by the server's clock.

### Who is asking

The platform's own check (`verify_jwt`) is off for this function, as Supabase advises for projects with
publishable and secret keys: it only understands the older kind. The function asks the project's Auth
service about the token before it reads the body, which covers the signature, the expiry and a session
that was signed out. Whether that account is the owner is decided in the database, by `claude_reserve`.

The app's page is the only one a browser lets in: preflights and answers carry permission for
`https://appassets.androidplatform.net` and for nothing else. The gateway of the local stack answers
preflights itself and allows every page, so test this past it, as `claude.mjs` does.

### Money

The rules are those of the Android shell (`most`, `cost` and `converse` in `Main.java`), which does the
same when the key is on the phone.

1. Before anything is sent, `claude_reserve` records the most the request can cost. If that is more than
   is left of the month's budget, nothing is sent.
2. A complete answer that says what it used replaces that with the real cost. Complete means a message with
   its content and the reason it stopped, and it must have used at least one input token. If another
   model answered than was asked, it is never counted below what was set aside.
3. An error releases it only if its status and its type both say that Anthropic turned the request away
   (`REJECTED` and `REJECTIONS` in `functions/ask-claude/rules.js`).
4. Anything else keeps it: a timeout, a dropped connection, an unreadable answer, a stopped function.

So the total can be higher than Anthropic's bill, and not lower, as long as two things hold that this
assumes and does not prove:

- Anthropic charges nothing for a request it rejects with a 4xx. Rule 3 releases the money on that ground.
- No other model answers than the one asked, since the request names no fallback. What is set aside is at
  the asked model's price. If a dearer one did answer and its answer could not be settled, the total would
  be too low.

If the phone goes away in the middle, the function carries on and settles. Set a monthly limit in
Anthropic's Console as well: that one holds even if something here is wrong.

### Functions for the app

Like the vault's: owner only, 42501 for anyone else, and only in a session that still exists (section 1).

- `claude_state()` returns `state`.
- `claude_set_budget(p_budget bigint)` returns `state`. The budget is 5 dollars until it is set, and can be
  0 to 50000000000 (50 dollars). Anything else, null included, changes nothing: compare `budget`.

### Functions for `ask-claude`

Secret key only. A signed-in session gets 42501, the owner's included.

- `claude_reserve(p_uid uuid, p_model text, p_most bigint)` returns `{"status":"ok","id","state"}`, or
  `busy`, `slow_down` or `budget` with the state, in that order, or `not_owner`. It holds the owner's lock,
  so two instances of the function can never both be let in.
- `claude_settle(p_uid uuid, p_id bigint, p_cost bigint)` ends a request and returns the state. A null
  `p_cost` means the cost is not known: what was set aside stays counted, and the next request need not
  wait. Only an open request of that account can be ended, and only once; anything else changes nothing.

A request that is never ended, because the function was stopped, holds up the next one for three minutes.

### What is kept

`private.claude_requests` has one row a request: the account, the month, the model, the amount set aside,
the cost, and when it began and ended. `private.claude_settings` has the budget. Never the photo, the
answer, a hash of either, or an address. Rows older than last month go when a new one is written.

The photo reaches the function, and Claude's answer leaves it, in readable form: unlike the vault, none of
this is encrypted for the phone alone. That is so for every request that gets as far as the function,
also when the budget or a missing key then stops it and nothing goes to Anthropic. The platform keeps
request logs of its own, with times, statuses and sizes. What is in those, and for how long, is outside
what the function controls.

The function writes nothing to its log. Keep it so: no `console` in `functions/`, and the SDK's own logging stays off.

### The key, and the stand-in

The key is the function's secret `ANTHROPIC_API_KEY`. Use one made for this project alone, in a Console
workspace with its own spend limit. An Admin API key is not accepted.

Anthropic's address is a constant. The tests need a stand-in, and the function uses one only when all of
this is true (`address` in `rules.js`): `SUPABASE_URL` is exactly the local stack's `http://kong:8000`,
`DENO_DEPLOYMENT_ID` and `SB_REGION` are absent, and `CLAUDE_STAND_IN_PORT` is a port number. The stand-in
is then that port on the computer Docker runs on. The platform sets the first three itself: on a hosted
project the URL is always `https`, and a secret cannot have a name that starts with `SUPABASE_`. So
setting `CLAUDE_STAND_IN_PORT` there does nothing. `ANTHROPIC_BASE_URL`, which the SDK would otherwise
follow, is ignored everywhere, and the function refuses to send to any address but the one it chose.

### Deploying

From the top folder, with the project named every time. `functions deploy` takes `verify_jwt` from
`config.jsonc` in this folder and nothing else from it. `config push` does not touch functions, so
`cloud/supabase/config.jsonc` has no entry for this one.

```sh
npx supabase db push --remote=<project ref> --dry-run     # then without --dry-run
npx supabase secrets set --remote=<project ref> --env-file <file with only ANTHROPIC_API_KEY in it>
npx supabase functions deploy ask-claude --remote=<project ref> --use-api
```

`secrets set` uploads every name in the file, so never give it one that holds other keys. The SDK is
pinned in `functions/ask-claude/deno.json`. What the SDK itself depends on is resolved at deployment: the CLI
does not read a `deno.lock`.

## 9. Run it locally (Docker, free)

```sh
npx supabase start                 # first start pulls images
npx supabase db reset              # rebuild from the migrations
npx supabase test db               # pgTAP
node test/cloud/security.mjs       # REST, storage and auth checks
npm run test:cloud-claude          # Ask Claude, with a stand-in for Anthropic
npm run test:cloud-claude-app      # the same function, asked by the app itself in Chrome
npx supabase config validate --workdir supabase/cloud
npx supabase stop
```

`security.mjs` creates two users named `hv-sec-…`, makes one the owner, and deletes everything it made,
through the Storage API for objects. It refuses to run where another owner is registered unless
`ALLOW_OWNER_RESET=1`, and then restores that owner afterwards. Against a real project, stop syncing
while it runs: the owner has no access until it finishes, and the budget cases lower the shared
limits for a moment.

`claude.mjs` does the same with users named `hv-claude-…`, under the same rule about a registered owner.
It serves the function itself, so do not have `supabase functions serve` running. It uses a made-up key and
sends nothing to Anthropic. With `CLAUDE_REAL=1` it makes one real, paid request instead, through a
function that is already being served with a real key; the top of the file says how.
`claude-app.mjs` has the same users, the same rules and the same stand-in (`claude-stack.mjs`), and drives
the built app at its own address. Run one of the two at a time. It needs Google Chrome and `openssl`.
`npm run test:claude-rules`, part of `npm test`, checks the function's rules without Docker.

To remove the storage guards: `drop function private.guard_vault_object() cascade;`
