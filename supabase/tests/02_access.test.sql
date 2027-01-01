-- Behaviour of every function, the budgets and the storage policies, as each role.
-- Everything runs in one transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(367);

\set A '00000000-0000-4000-a000-00000000000a'
\set B '00000000-0000-4000-a000-00000000000b'
\set kdf '{"name":"PBKDF2-SHA256","salt":"c2FsdA==","iterations":600000}'
insert into auth.users (id, email) values (:'A', 'owner@test.invalid'), (:'B', 'stranger@test.invalid');

-- One session each. A session has its account's id here, which keeps the claims short.
insert into auth.sessions (id, user_id) values (:'A', :'A'), (:'B', :'B');
create function pg_temp.act_as(p_uid text) returns text language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated', 'session_id', p_uid)::text, true);
$$;
create function pg_temp.env(p_text text) returns jsonb language sql as $$
  select jsonb_build_object('v', 1, 'n', 'nonce', 'c', p_text);
$$;
-- Every client call, with whatever epoch is given.
create temp table calls (label text, sql text) on commit drop;
insert into calls values
  ('vault_open', 'select public.vault_open()'),
  ('vault_init', format('select public.vault_init(%L, ''kc'')', :'kdf')),
  ('vault_reset', 'select public.vault_reset(%1$L)'),
  ('vault_usage', 'select public.vault_usage(%1$L)'),
  ('push_item', 'select public.push_item(''x'', null, ''{"v":1,"n":"n","c":"c"}'', false, %1$L)'),
  ('pull_items', 'select public.pull_items(0, 10, %1$L)'),
  ('push_photo', 'select public.push_photo(''x'', 10, repeat(''a'', 64), false, %1$L)'),
  ('mark_photo_uploaded', 'select public.mark_photo_uploaded(''x'', %1$L)'),
  ('photo_status', 'select public.photo_status(array[''x''], %1$L)'),
  ('pending_photos', 'select public.pending_photos(null, 10, %1$L)');
grant select on calls to anon, authenticated, service_role;
create function pg_temp.run(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb; begin execute p_sql into r; return r; end;
$$;

-- With no owner registered, nobody is let in.
select pg_temp.act_as(:'A');
set local role authenticated;
select throws_ok('select public.vault_open()', '42501', 'not the vault owner', 'no registered owner: refused');
reset role;
select is(public.admin_set_owner(:'A') ->> 'status', 'ok', 'admin_set_owner registers the owner');
select is(public.admin_get_owner(), :'A'::uuid, 'admin_get_owner reads it back');

-- ---------------------------------------------------------------------------
-- Vault lifecycle
-- ---------------------------------------------------------------------------
set local role authenticated;
select is(public.vault_open() -> 'epoch', 'null'::jsonb, 'vault_open before init: epoch is null');
select is(public.vault_open() -> 'kdf', 'null'::jsonb, 'vault_open before init: kdf is null');
select is(public.vault_open() -> 'key_check', 'null'::jsonb, 'vault_open before init: key_check is null');
select is((public.vault_open() -> 'limits' ->> 'max_item_bytes')::int, 49152, 'vault_open reports the limits');
select is((public.vault_open() -> 'usage' ->> 'items')::int, 0, 'vault_open reports usage');
select is(pg_temp.run(format(sql, gen_random_uuid())), '{"status":"epoch","epoch":null}'::jsonb, label || ' before init: epoch null')
from calls where label not in ('vault_open', 'vault_init');
select is(pg_temp.run(format(sql, null)), '{"status":"epoch","epoch":null}'::jsonb, label || ' before init with a null epoch is still refused')
from calls where label not in ('vault_open', 'vault_init');

select throws_ok(format('select public.vault_init(%L, %L)', k, c), '22023', null, 'vault_init rejects ' || why)
from (values
  (null, 'kc', 'null kdf'),
  ('[]', 'kc', 'a kdf that is not an object'),
  ('"x"', 'kc', 'a scalar kdf'),
  ('{"name":"PBKDF2-SHA256","salt":"s"}', 'kc', 'missing iterations'),
  ('{"name":"scrypt","salt":"s","iterations":600000}', 'kc', 'another kdf name'),
  ('{"name":"PBKDF2-SHA256","salt":5,"iterations":600000}', 'kc', 'a non-string salt'),
  ('{"name":"PBKDF2-SHA256","salt":"","iterations":600000}', 'kc', 'an empty salt'),
  (format('{"name":"PBKDF2-SHA256","salt":"%s","iterations":600000}', repeat('s', 65)), 'kc', 'a long salt'),
  ('{"name":"PBKDF2-SHA256","salt":"s","iterations":"600000"}', 'kc', 'string iterations'),
  ('{"name":"PBKDF2-SHA256","salt":"s","iterations":99999}', 'kc', 'too few iterations'),
  ('{"name":"PBKDF2-SHA256","salt":"s","iterations":10000001}', 'kc', 'too many iterations'),
  ('{"name":"PBKDF2-SHA256","salt":"s","iterations":600000.5}', 'kc', 'fractional iterations'),
  ('{"name":"PBKDF2-SHA256","salt":"s","iterations":600000,"x":1}', 'kc', 'extra kdf keys'),
  (:'kdf', null, 'a null key check'),
  (:'kdf', repeat('k', 201), 'a long key check')
) v (k, c, why);
select public.vault_init(:'kdf', 'kc') as init \gset
select is(:'init'::jsonb ->> 'status', 'ok', 'vault_init creates the vault');
select :'init'::jsonb ->> 'epoch' as e \gset
-- The folders photos go in: <uid>/<epoch>
select :'A' || '/' || :'e' as "AE", :'B' || '/' || :'e' as "BE" \gset
select is(
  public.vault_init('{"name":"PBKDF2-SHA256","salt":"other","iterations":100000}', 'other'),
  jsonb_build_object('status', 'exists', 'epoch', :'e', 'kdf', :'kdf'::jsonb, 'key_check', 'kc'),
  'vault_init again changes nothing and returns the stored parameters'
);
select is(public.vault_open() ->> 'epoch', :'e', 'vault_open returns the epoch');
select is(public.vault_open() -> 'kdf', :'kdf'::jsonb, 'vault_open returns the kdf');
select is(
  pg_temp.run(format(sql, :'B')), jsonb_build_object('status', 'epoch', 'epoch', :'e'),
  label || ' with the wrong epoch answers epoch'
) from calls where label not in ('vault_open', 'vault_init');
select is(
  pg_temp.run(format(sql, null)), jsonb_build_object('status', 'epoch', 'epoch', :'e'),
  label || ' with a null epoch answers epoch'
) from calls where label not in ('vault_open', 'vault_init');
select is((public.vault_usage(:'e') ->> 'item_rows')::int + (public.vault_usage(:'e') ->> 'photo_rows')::int, 0,
  'wrong-epoch calls wrote nothing');

-- ---------------------------------------------------------------------------
-- Items
-- ---------------------------------------------------------------------------
select throws_ok(format('select public.push_item(%L, null, %L, %s, %L)', 'bad', d, del, :'e'), '22023', null,
  'push_item rejects ' || coalesce(d, 'null data') || ' deleted=' || del)
from (values (null), ('{}'), ('[]'), ('"v"'), ('5'), ('null'), ('["v","n","c"]'), ('{"v":1,"n":"n"}'),
             ('{"v":"1","n":"n","c":"c"}'), ('{"v":1,"n":2,"c":"c"}'), ('{"v":1,"n":"n","c":null}'),
             ('{"v":1,"n":"n","c":"c","name":"leak"}')) v (d),
     unnest(array['false', 'true']) del;
select throws_ok(format('select public.push_item(%L, null, %L, false, %L)', i, pg_temp.env('a'), :'e'), '22023', null, 'push_item rejects a bad id')
from unnest(array[null, '', 'a/b', '../x', 'a b', E'a\n', 'é', repeat('a', 65)]) i;
select throws_ok(format('select public.push_item(''i1'', null, %L, null, %L)', pg_temp.env('a'), :'e'), '22023', null, 'push_item needs p_deleted');

select public.push_item('i1', null, pg_temp.env('one'), false, :'e') ->> 'rev' as r1 \gset
select public.push_item(repeat('Z', 64), null, pg_temp.env('two'), false, :'e') ->> 'rev' as r2 \gset
select ok(:r2 > :r1, 'inserts get rising revs; a 64-character id is accepted');
select is(public.push_item('i1', null, pg_temp.env('one'), false, :'e'), jsonb_build_object('status', 'ok', 'rev', :r1), 'identical retry returns the same rev');
select is(
  public.push_item('i1', 0, pg_temp.env('stale'), false, :'e'),
  jsonb_build_object('status', 'conflict', 'rev', :r1, 'data', pg_temp.env('one'), 'deleted', false),
  'stale base is a conflict that returns the stored envelope'
);
select is(public.push_item('i1', null, pg_temp.env('one'), true, :'e') ->> 'status', 'conflict', 'same data with a different deleted flag is not a retry');
select public.push_item('i1', :r1, pg_temp.env('uno'), false, :'e') ->> 'rev' as r3 \gset
select is(:r3, :r2 + 1, 'matching base updates; retries and conflicts consumed no rev');
select public.push_item('i1', :r3, pg_temp.env('gone'), true, :'e') ->> 'rev' as r4 \gset
select is(
  public.pull_items(0, 10, :'e') -> 'rows' -> 1,
  jsonb_build_object('id', 'i1', 'rev', :r4, 'data', pg_temp.env('gone'), 'deleted', true),
  'a tombstone keeps its envelope and is pulled'
);
select is(public.push_item('i1', :r3, pg_temp.env('gone'), true, :'e'), jsonb_build_object('status', 'ok', 'rev', :r4), 'tombstone retry is safe');
select is(public.push_item('i1', :r4, pg_temp.env('back'), false, :'e') ->> 'status', 'ok', 'a tombstone can be revived at its rev');
select is(public.push_item('t1', b, pg_temp.env('t'), true, :'e'), '{"status":"ok","rev":null}'::jsonb, 'a tombstone for an unknown id is answered, base ' || coalesce(b::text, 'null'))
from unnest(array[null, 5]) b;
select is((public.vault_usage(:'e') ->> 'item_rows')::int, 2, '... and not stored');
select public.push_item('t1', null, pg_temp.env('t'), false, :'e') ->> 'rev' as t1 \gset
select is(public.push_item('t1', :t1, pg_temp.env('t'), true, :'e') ->> 'status', 'ok', 'a tombstone for a known id is stored');

-- Pull shape
select is(public.pull_items(0, 2, :'e') -> 'more', 'true'::jsonb, 'more is true when rows remain');
select is(public.pull_items(0, 3, :'e') -> 'more', 'false'::jsonb, 'more is false on an exactly full last page');
select is(jsonb_array_length(public.pull_items(0, 0, :'e') -> 'rows'), 1, 'p_limit is clamped up to 1');
select is(public.pull_items(999999999, 10, :'e'), '{"status":"ok","rows":[],"more":false}'::jsonb, 'an empty page');
select is(jsonb_array_length(public.pull_items(null, null, :'e') -> 'rows'), 3, 'null cursor and limit mean from the start, 500 rows');

-- Item budgets
reset role;
update private.limits set max_items = 3;
set local role authenticated;
select public.push_item('t2', null, pg_temp.env('t'), false, :'e') ->> 'rev' as t2 \gset
reset role;
update private.limits set max_items = 2;
set local role authenticated;
select is(public.push_item('i3', null, pg_temp.env('x'), false, :'e'), '{"status":"over_budget","reason":"items"}'::jsonb, 'over budget: items on insert');
select is(
  public.push_item('t1', (select (r ->> 'rev')::bigint from jsonb_array_elements(public.pull_items(0, 10, :'e') -> 'rows') r where r ->> 'id' = 't1'), pg_temp.env('x'), false, :'e'),
  '{"status":"over_budget","reason":"items"}'::jsonb, 'over budget: items on revive'
);
select is(public.push_item(repeat('Z', 64), :r2, pg_temp.env('edit'), false, :'e') ->> 'status', 'ok', 'editing a live item is allowed at the item limit');
select is(public.push_item('t2', :t2, pg_temp.env('t'), true, :'e') ->> 'status', 'ok', 'a tombstone is allowed at the item limit');
reset role;
update private.limits set max_items = 5000, max_rows = 4;
set local role authenticated;
select is(public.push_item('i3', null, pg_temp.env('x'), false, :'e'), '{"status":"over_budget","reason":"rows"}'::jsonb, 'over budget: rows, reached with tombstones');
select is(public.push_item('t3', null, pg_temp.env('x'), true, :'e'), '{"status":"ok","rev":null}'::jsonb, 'at the row ceiling an unknown tombstone still needs no row');
reset role;
update private.limits set max_rows = 20000, max_item_bytes = octet_length(pg_temp.env(repeat('x', 100))::text), max_tombstone_bytes = octet_length(pg_temp.env(repeat('x', 50))::text);
set local role authenticated;
select is(public.push_item('i3', null, pg_temp.env(repeat('x', 101)), false, :'e'), '{"status":"over_budget","reason":"item_size"}'::jsonb, 'over budget: item_size');
select is(public.push_item('i3', null, pg_temp.env(repeat('x', 51)), true, :'e'), '{"status":"over_budget","reason":"item_size"}'::jsonb, 'over budget: tombstone size');
select is(public.push_item('i3', null, pg_temp.env(repeat('x', 100)), false, :'e') ->> 'status', 'ok', 'exactly max_item_bytes fits');
select is(public.push_item('t3', null, pg_temp.env(repeat('x', 50)), true, :'e') ->> 'status', 'ok', 'exactly max_tombstone_bytes fits');

-- ---------------------------------------------------------------------------
-- Photos and storage policies
-- ---------------------------------------------------------------------------
reset role;
update private.limits set max_item_bytes = 49152, max_tombstone_bytes = 1024;
create function pg_temp.put(p_name text, p_meta jsonb default '{"size": 1234}') returns void language sql as $$
  insert into storage.objects (bucket_id, name, metadata) values ('vault', p_name, p_meta);
$$;
create function pg_temp.del(p_name text) returns int language plpgsql as $$
declare n int; begin
  perform set_config('storage.allow_delete_query', 'true', true);
  delete from storage.objects where bucket_id = 'vault' and name = p_name;
  get diagnostics n = row_count; return n; end;
$$;
\set sha 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
\set sha2 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
set local role authenticated;
select is(public.push_photo('p1', b, :'sha', false, :'e'), '{"status":"over_budget","reason":"photo_size"}'::jsonb, 'photo size refused: ' || coalesce(b::text, 'null'))
from unnest(array[null, -1, 0, 3145729]) b;
select throws_ok(format('select public.push_photo(''p1'', 10, %L, false, %L)', h, :'e'), '22023', null, 'push_photo rejects a bad sha256')
from unnest(array[null, '', repeat('A', 64), repeat('a', 63), repeat('a', 65), repeat('a', 100000)]) h;
select throws_ok(format('select public.push_photo(''a/b'', 10, %L, false, %L)', :'sha', :'e'), '22023', null, 'push_photo rejects a bad id');
select throws_ok(format('select public.push_photo(''p1'', 10, %L, null, %L)', :'sha', :'e'), '22023', null, 'push_photo needs p_deleted');
select throws_ok(format('select pg_temp.put(%L)', :'AE' || '/p1'), '42501', null, 'storage refuses an unregistered name');

select public.push_photo('p1', 1000, :'sha', false, :'e') as p \gset
select is(:'p'::jsonb - 'rev', '{"status":"ok","uploaded":false}'::jsonb, 'register a photo');
select is(public.push_photo('p1', 1000, :'sha', false, :'e'), :'p'::jsonb, 'registering again is idempotent');
select is(public.push_photo('p1', 1001, :'sha', false, :'e'), jsonb_build_object('status', 'conflict', 'bytes', 1000, 'sha256', :'sha', 'uploaded', false), 'other bytes on a live id is a conflict');
select is(public.push_photo('p1', 1000, :'sha2', false, :'e') ->> 'status', 'conflict', 'another sha256 on a live id is a conflict');
select is((public.vault_usage(:'e') ->> 'photo_bytes')::int, 3145728, 'a pending photo is accounted at the maximum');
select is(public.mark_photo_uploaded('p1', :'e'), '{"status":"missing"}'::jsonb, 'mark before upload: missing');

select throws_ok(format('select pg_temp.put(%L)', n), '42501', null, 'storage refuses ' || n)
from unnest(array[:'BE' || '/p1', :'AE' || '/p1.jpg', :'AE' || '/x/p1', :'AE' || '/', 'p1']) n;
select lives_ok(format('select pg_temp.put(%L)', :'AE' || '/p1'), 'storage accepts a registered, pending photo');
select is(public.push_photo('p1', null, null, true, :'e'), '{"status":"object_exists"}'::jsonb, 'tombstone refused while the object exists');
select public.mark_photo_uploaded('p1', :'e') as m \gset
select is(:'m'::jsonb - 'rev', '{"status":"ok","bytes":1234}'::jsonb, 'mark records the real size');
select is(public.mark_photo_uploaded('p1', :'e'), :'m'::jsonb, 'mark is idempotent');
select is((public.vault_usage(:'e') ->> 'photo_bytes')::int, 1234, 'confirming lowers the accounted total to the real size');
with u as (update storage.objects set metadata = '{"size": 1}' where bucket_id = 'vault' returning 1)
select is((select count(*)::int from u), 0, 'objects cannot be updated');
reset role;
select throws_ok($$update storage.objects set version = 'v2' where bucket_id = 'vault'$$, '42501', 'vault objects are immutable', 'guard, RLS bypassed: no overwrite');
select lives_ok($$update storage.objects set last_accessed_at = now() where bucket_id = 'vault'$$, 'guard, RLS bypassed: bookkeeping updates pass');
set local role authenticated;
select is(pg_temp.del(:'AE' || '/p1'), 1, 'the owner can delete the object');
select throws_ok(format('select pg_temp.put(%L)', :'AE' || '/p1'), '42501', null, 'no second upload while the row still says uploaded');
select is(public.mark_photo_uploaded('p1', :'e'), '{"status":"missing"}'::jsonb, 'mark after the object is gone: missing');
select public.push_photo('p1', null, null, true, :'e') as t \gset
select is(:'t'::jsonb ->> 'status', 'ok', 'tombstone accepted once the object is gone');
select is(public.push_photo('p1', 5, repeat('x', 100000), true, :'e'), :'t'::jsonb, 'tombstone again is unchanged and ignores bytes and sha256');
select is(
  public.photo_status(array['p1', 'nope', null], :'e'),
  '{"status":"ok","rows":[{"id":"p1","uploaded":false,"deleted":true,"bytes":0,"sha256":""}]}'::jsonb,
  'photo_status shows a cleared tombstone and skips unknown ids'
);
select throws_ok(format('select pg_temp.put(%L)', :'AE' || '/p1'), '42501', null, 'no upload to a tombstone');
select is(public.mark_photo_uploaded('p1', :'e'), '{"status":"missing"}'::jsonb, 'mark on a tombstone: missing');
select is(public.push_photo('ghost', null, null, true, :'e'), '{"status":"ok","rev":null}'::jsonb, 'tombstoning an unknown photo');
select is((public.vault_usage(:'e') ->> 'photo_rows')::int, 1, '... creates no row');
select throws_ok(format('select public.photo_status(array_fill(''x''::text, array[501]), %L)', :'e'), '22023', null, 'photo_status takes at most 500 ids');
select is(jsonb_array_length(public.photo_status(array_fill('x'::text, array[500]), :'e') -> 'rows'), 0, 'photo_status accepts 500 ids');

-- Storage commits with RLS bypassed, so the guards must hold for a privileged writer too.
reset role;
select throws_ok(format('select pg_temp.put(%L)', n), '42501', 'no photo is waiting for this object', 'guard, RLS bypassed: ' || why)
from (values (:'AE' || '/p1', 'tombstoned row'), (:'AE' || '/p2', 'no row'), (:'BE' || '/p1', 'not the owner folder'), ('p1', 'no folder')) v (n, why);
select lives_ok($$insert into storage.buckets (id, name) values ('other', 'other')$$, 'another bucket');
select lives_ok($$insert into storage.objects (bucket_id, name, version) values ('other', 'free', 'v1')$$, 'the guard ignores other buckets');
select throws_ok(format($$update storage.objects set bucket_id = 'vault', name = %L where bucket_id = 'other'$$, :'AE' || '/p2'),
  '42501', 'vault objects are immutable', 'nothing can be moved into the vault');

-- An object with no live row, as could be left from before the guard existed
update public.vault_photos set deleted = false, bytes = 1, sha256 = :'sha' where owner = :'A' and id = 'p1';
insert into public.vault_photos (owner, id, rev, bytes, sha256) values (:'A', 'p2', nextval('private.rev'), 1, :'sha');
select pg_temp.put(:'AE' || '/p1');
select pg_temp.put(:'AE' || '/p2');
update public.vault_photos set deleted = true, bytes = 0, sha256 = '' where owner = :'A' and id = 'p1';
delete from public.vault_photos where owner = :'A' and id = 'p2';
set local role authenticated;
select is(public.push_photo('p1', 10, :'sha', false, :'e'), '{"status":"object_exists"}'::jsonb, 'revive refused while an object sits at the path');
select is(public.push_photo('p2', 10, :'sha', false, :'e'), '{"status":"object_exists"}'::jsonb, 'register refused while an object sits at the path');
select is(pg_temp.del(:'AE' || '/p1') + pg_temp.del(:'AE' || '/p2'), 2, 'the owner can clear them');
select is(public.push_photo('p1', 20, :'sha2', false, :'e') ->> 'uploaded', 'false', 'revive with new content');

-- Sizes storage should never report, but which must not be trusted
create temp table sizes (n int, meta jsonb) on commit drop;
insert into sizes values (1, null), (2, '{}'), (3, '{"size":null}'), (4, '{"size":0}'), (5, '{"size":-5}'),
  (6, '{"size":3145729}'), (7, '{"size":"abc"}'), (8, '{"size":99999999999999999999999}');
select is(public.push_photo('s' || n, 10, :'sha', false, :'e') ->> 'status', 'ok', 'register s' || n) from sizes;
select lives_ok(format('select pg_temp.put(%L, %L)', :'AE' || '/s' || n, meta), 'store s' || n) from sizes;
select is(public.mark_photo_uploaded('s' || n, :'e'), '{"status":"invalid_object"}'::jsonb, 'invalid object size: ' || coalesce(meta::text, 'no metadata')) from sizes;
select is(pg_temp.del(:'AE' || '/s' || n), 1, 'clear s' || n) from sizes;
select is(public.push_photo('s' || n, null, null, true, :'e') ->> 'status', 'ok', 'tombstone s' || n) from sizes;

-- Photo budgets. p1 is live and pending, so it is accounted at 3 MiB.
reset role;
update private.limits set photo_bytes = 2 * 3145728 - 1;
set local role authenticated;
select is(public.push_photo('p2', 1, :'sha', false, :'e'), '{"status":"over_budget","reason":"photo_bytes"}'::jsonb, 'a 1-byte claim still reserves the maximum');
select is(public.push_photo('s1', 1, :'sha', false, :'e'), '{"status":"over_budget","reason":"photo_bytes"}'::jsonb, 'reviving is budgeted too');
select is(public.push_photo('p1', 20, :'sha2', false, :'e') ->> 'status', 'ok', 'an idempotent register is not budgeted twice');
reset role;
update private.limits set photo_bytes = 2 * 3145728;
set local role authenticated;
select is(public.push_photo('p2', 1, :'sha', false, :'e') ->> 'status', 'ok', 'exactly the budget fits');
reset role;
update private.limits set photo_bytes = 838860800, max_rows = 10;
set local role authenticated;
select is((public.vault_usage(:'e') ->> 'photo_rows')::int, 10, 'ten photo rows, mostly tombstones');
select is(public.push_photo('p3', 1, :'sha', false, :'e'), '{"status":"over_budget","reason":"rows"}'::jsonb, 'photo rows ceiling counts tombstones');
select is(public.push_photo('s1', 1, :'sha', false, :'e') ->> 'status', 'ok', 'reviving adds no row, so the ceiling does not block it');
reset role;
update private.limits set max_rows = 20000;

-- ---------------------------------------------------------------------------
-- Constraints hold even for a writer that skips the functions
-- ---------------------------------------------------------------------------
select throws_ok(format('insert into public.vault_items (owner, id, rev, data) values (%L, %L, 1, %L)', :'A', i, d), '23514', null, 'vault_items constraint: ' || why)
from (values ('a/b', '{"v":1,"n":"n","c":"c"}', 'id pattern'), ('ok', '{"name":"plain"}', 'envelope'), ('ok', '7', 'scalar data')) v (i, d, why);
select throws_ok(format('insert into public.vault_photos (owner, id, rev, bytes, sha256, uploaded, deleted) values (%L, %L, 1, %s, %L, %L, %L)', :'A', i, b, h, u, d), '23514', null, 'vault_photos constraint: ' || why)
from (values
  ('a.b', 1, repeat('a', 64), false, false, 'id pattern'),
  ('ok', 0, repeat('a', 64), false, false, 'live needs bytes'),
  ('ok', 1, 'zz', false, false, 'live needs a sha256'),
  ('ok', 0, '', true, true, 'tombstone is not uploaded'),
  ('ok', 5, '', false, true, 'tombstone has no bytes'),
  ('ok', 0, 'x', false, true, 'tombstone has no sha256'),
  ('ok', 0, repeat('x', 1000), false, true, 'sha256 is bounded')
) v (i, b, h, u, d, why);

-- ---------------------------------------------------------------------------
-- Tables are closed to every API role
-- ---------------------------------------------------------------------------
create temp table dml (verb text, sql text) on commit drop;
insert into dml values
  ('select', 'select * from %s'), ('insert', 'insert into %s default values'),
  ('update', 'update %s set owner = owner'), ('delete', 'delete from %s'), ('truncate', 'truncate %s');
grant select on dml to anon, authenticated, service_role;
create temp table vt as select unnest(array['public.vault_meta', 'public.vault_items', 'public.vault_photos']) t;
grant select on vt to anon, authenticated, service_role;

select pg_temp.act_as(:'A');
set local role authenticated;
select throws_ok(format(sql, t), '42501', null, 'owner session: no ' || verb || ' on ' || t) from dml, vt;
select throws_ok('select * from private.owner', '42501', null, 'owner session: allowlist is closed');
select throws_ok('update private.limits set max_items = 1', '42501', null, 'owner session: limits are closed');
select throws_ok($$select nextval('private.rev')$$, '42501', null, 'owner session: rev sequence is closed');
select throws_ok(format('select private.lock_owner(%L)', :'A'), '42501', null, 'owner session: internal helpers are closed');
select throws_ok('select public.admin_get_owner()', '42501', null, 'owner session: no admin_get_owner');
select throws_ok(format('select public.admin_set_owner(%L)', :'A'), '42501', null, 'owner session: no admin_set_owner');
reset role;
set local role anon;
select throws_ok(format(sql, t), '42501', null, 'anon: no ' || verb || ' on ' || t) from dml, vt;
select throws_ok(format(sql, :'e'), '42501', null, 'anon: no ' || label) from calls;
select throws_ok('select public.admin_get_owner()', '42501', null, 'anon: no admin_get_owner');
reset role;
set local role service_role;
select throws_ok(format(sql, t), '42501', null, 'service_role: no ' || verb || ' on ' || t) from dml, vt where verb <> 'select';
select is((select count(*)::int from public.vault_meta), 1, 'service_role can select for verification');
select throws_ok(format(sql, :'e'), '42501', null, 'service_role: no ' || label) from calls;
reset role;

-- ---------------------------------------------------------------------------
-- Signed-in stranger: same refusal everywhere, whether or not the owner is at budget
-- ---------------------------------------------------------------------------
select pg_temp.put(:'AE' || '/p2');
select pg_temp.act_as(:'B');
set local role authenticated;
select throws_ok(format(sql, :'e'), '42501', 'not the vault owner', 'stranger: ' || label || ' refused') from calls;
select throws_ok(format(sql, t), '42501', null, 'stranger: no ' || verb || ' on ' || t) from dml, vt;
reset role;
update private.limits set max_items = 0, photo_bytes = 0, max_rows = 0;
set local role authenticated;
select throws_ok(format(sql, :'e'), '42501', 'not the vault owner', 'stranger, owner at budget: ' || label || ' refused the same way') from calls;
select is((select count(*)::int from storage.objects), 0, 'stranger sees no objects');
select is(pg_temp.del(:'AE' || '/p2'), 0, 'stranger deletes nothing');
select throws_ok(format('select pg_temp.put(%L)', n), '42501', null, 'stranger cannot store ' || n)
from unnest(array[:'AE' || '/p1', :'BE' || '/p1']) n;
reset role;
update private.limits set max_items = 5000, photo_bytes = 838860800, max_rows = 20000;

-- ---------------------------------------------------------------------------
-- Owner rotation, then reset
-- ---------------------------------------------------------------------------
select public.admin_set_owner(:'B');
select pg_temp.act_as(:'A');
set local role authenticated;
select throws_ok(format(sql, :'e'), '42501', 'not the vault owner', 'previous owner: ' || label || ' refused') from calls;
select is((select count(*)::int from storage.objects), 0, 'previous owner sees no objects');
select throws_ok(format('select pg_temp.put(%L)', :'AE' || '/p1'), '42501', null, 'previous owner cannot upload');
select pg_temp.act_as(:'B');
select is(public.vault_open() -> 'epoch', 'null'::jsonb, 'the new owner does not inherit the old vault');
select is(public.vault_init(:'kdf', 'kc') ->> 'status', 'ok', 'the new owner starts their own');
reset role;
select public.admin_set_owner(:'A');
select pg_temp.act_as(:'A');
set local role authenticated;
select is(public.vault_reset(:'e'), '{"status":"objects_exist","count":1}'::jsonb, 'reset refused while objects exist');
select is(public.vault_open() ->> 'epoch', :'e', '... and nothing was deleted');
select is(pg_temp.del(:'AE' || '/p2'), 1, 'owner removes the object');
select is(public.vault_reset(:'B')->> 'status', 'epoch', 'reset refused with a wrong epoch');
select is(public.vault_reset(:'e'), '{"status":"ok"}'::jsonb, 'reset works');
select is(public.vault_open() -> 'epoch', 'null'::jsonb, 'the vault is uninitialised again');
select is(public.push_item('i1', null, pg_temp.env('x'), false, :'e'), '{"status":"epoch","epoch":null}'::jsonb, 'the old epoch is dead');
select isnt(public.vault_init(:'kdf', 'kc') ->> 'epoch', :'e', 'a new vault has a new epoch');
reset role;
select is(
  (select count(*)::int from public.vault_items where owner = :'A') + (select count(*)::int from public.vault_photos where owner = :'A'),
  0, 'reset removed every row of this owner'
);
select is((select count(*)::int from public.vault_meta where owner = :'B'), 1, 'reset left the other account alone');
delete from auth.users where id = :'A';
select is(public.admin_get_owner(), null, 'deleting the owner account clears the allowlist');
select is((select count(*)::int from public.vault_meta where owner = :'A'), 0, '... and its vault');

select * from finish();
rollback;
