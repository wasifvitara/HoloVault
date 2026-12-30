-- Behaviour: owner, signed-in stranger, anon, budgets, storage policies.
-- Everything runs in one transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(66);

insert into auth.users (id, email) values
  ('00000000-0000-4000-a000-00000000000a', 'owner@test.invalid'),
  ('00000000-0000-4000-a000-00000000000b', 'stranger@test.invalid');
update private.limits set photo_bytes = 838860800, max_items = 5000, max_item_bytes = 32768, max_photo_bytes = 3145728;
select public.admin_set_owner('00000000-0000-4000-a000-00000000000a');
select is(public.admin_get_owner(), '00000000-0000-4000-a000-00000000000a'::uuid, 'admin_set_owner registers the owner');

-- ---------------------------------------------------------------------------
-- Owner A
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-a000-00000000000a","role":"authenticated"}', true);
set local role authenticated;

select is(public.push_item('i1', null, '{"name":"one"}', false) ->> 'status', 'ok', 'owner inserts an item');
select ok((select rev > 0 from public.vault_items where id = 'i1'), 'insert gets a server rev');
select is(
  (public.push_item('i1', null, '{"name":"one"}', false) ->> 'rev')::bigint,
  (select rev from public.vault_items where id = 'i1'),
  'identical retry returns the current rev without writing'
);
select is(public.push_item('i1', -1, '{"name":"other"}', false) ->> 'status', 'conflict', 'stale base rev is a conflict');
select is(
  public.push_item('i1', -1, '{"name":"other"}', false) -> 'data',
  '{"name":"one"}'::jsonb,
  'conflict returns the stored data'
);
select is((select data from public.vault_items where id = 'i1'), '{"name":"one"}'::jsonb, 'conflict leaves the row unchanged');
select rev as i1_before from public.vault_items where id = 'i1' \gset
select public.push_item('i1', :i1_before, '{"name":"two"}', false) ->> 'rev' as i1_after \gset
select ok(
  :i1_after > :i1_before and :i1_after = (select rev from public.vault_items where id = 'i1'),
  'matching base rev updates and returns the new, higher rev'
);
select is((select data from public.vault_items where id = 'i1'), '{"name":"two"}'::jsonb, 'update stored the new data');

select lives_ok(
  $$insert into public.vault_items (id, data) values ('i2', '{"name":"direct"}')$$,
  'owner may insert directly, bypassing the RPC'
);
select ok(
  (select rev > (select rev from public.vault_items where id = 'i1') from public.vault_items where id = 'i2'),
  'direct insert still gets the next rev'
);
select is(
  (select owner from public.vault_items where id = 'i2'),
  '00000000-0000-4000-a000-00000000000a'::uuid,
  'owner defaults to the caller'
);
update public.vault_items set owner = '00000000-0000-4000-a000-00000000000b', id = 'renamed' where id = 'i2';
select is(
  (select owner::text || '/' || id from public.vault_items where id = 'i2'),
  '00000000-0000-4000-a000-00000000000a/i2',
  'owner and id are immutable on update'
);
select throws_ok(
  $$insert into public.vault_items (owner, id, data) values ('00000000-0000-4000-a000-00000000000b', 'x', '{}')$$,
  '42501', null, 'owner cannot insert a row for another account'
);
select throws_ok($$delete from public.vault_items where id = 'i2'$$, '42501', null, 'hard delete is not permitted');
select throws_ok($$truncate public.vault_items$$, '42501', null, 'truncate is not permitted');
select throws_ok($$select * from private.owner$$, '42501', null, 'owner allowlist is not readable');
select throws_ok($$update private.limits set max_items = 999999$$, '42501', null, 'limits are not writable');
select throws_ok(
  $$select public.admin_set_owner('00000000-0000-4000-a000-00000000000b')$$,
  '42501', null, 'owner cannot call admin_set_owner'
);
select throws_ok(
  $$select public.push_item('i9', null, null, false)$$,
  '22023', null, 'a live item needs data'
);

select is(
  public.push_item('i2', (select rev from public.vault_items where id = 'i2'), null, true) ->> 'status',
  'ok', 'owner tombstones an item'
);
select ok(
  (select deleted and data is null from public.vault_items where id = 'i2'),
  'tombstone clears the data and keeps the row'
);
select is(public.vault_usage() ->> 'items', '1', 'usage counts live items only');

-- Photos and storage policies
select is(
  public.push_photo('p1', 1000, repeat('a', 64), false) ->> 'uploaded', 'false',
  'owner registers a photo, not yet uploaded'
);
select is(
  (public.push_photo('p1', 1000, repeat('a', 64), false) ->> 'rev')::bigint,
  (select rev from public.vault_photos where id = 'p1'),
  'registering the same photo again is idempotent'
);
select throws_ok(
  $$select public.push_photo('bad/id', 10, repeat('a', 64), false)$$,
  '23514', null, 'photo ids must be path-safe'
);
select is(public.mark_photo_uploaded('p1') ->> 'status', 'missing', 'mark reports missing before any object exists');
select throws_ok(
  $$insert into storage.objects (bucket_id, name) values ('vault', '00000000-0000-4000-a000-00000000000a/unregistered.jpg')$$,
  '42501', null, 'storage refuses an object with no registered photo row'
);
select throws_ok(
  $$insert into storage.objects (bucket_id, name) values ('vault', '00000000-0000-4000-a000-00000000000b/p1.jpg')$$,
  '42501', null, 'storage refuses the owner writing outside their own folder'
);
select lives_ok(
  $$insert into storage.objects (bucket_id, name, metadata) values ('vault', '00000000-0000-4000-a000-00000000000a/p1.jpg', '{"size": 1234}')$$,
  'storage accepts the object for a registered photo'
);
with u as (update storage.objects set metadata = '{"size": 1}' where bucket_id = 'vault' returning 1)
select is((select count(*)::int from u), 0, 'storage objects cannot be updated (no overwrite)');
select is(public.mark_photo_uploaded('p1') ->> 'bytes', '1234', 'mark records the real object size');
select ok((select uploaded and bytes = 1234 from public.vault_photos where id = 'p1'), 'photo row is now uploaded with the real size');
select is((select count(*)::int from storage.objects where bucket_id = 'vault'), 1, 'owner sees their object');
select is(public.push_photo('p1', null, null, true) ->> 'uploaded', 'false', 'owner tombstones a photo');
select ok((select deleted and not uploaded from public.vault_photos where id = 'p1'), 'photo tombstone clears uploaded');
select throws_ok(
  $$insert into storage.objects (bucket_id, name) values ('vault', '00000000-0000-4000-a000-00000000000a/p1b.jpg')$$,
  '42501', null, 'storage refuses objects once no live photo row matches'
);
select is(public.push_photo('p1', 500, repeat('b', 64), false) ->> 'uploaded', 'false', 'registering a tombstoned photo revives it');

-- ---------------------------------------------------------------------------
-- Budgets (limits changed as postgres, exercised as the owner)
-- ---------------------------------------------------------------------------
reset role;
update private.limits set max_items = 1;
set local role authenticated;
select is(public.push_item('i3', null, '{"name":"three"}', false) ->> 'reason', 'items', 'push_item reports over_budget: items');
select throws_ok(
  $$insert into public.vault_items (id, data) values ('i3', '{"name":"three"}')$$,
  'VB001', 'vault budget exceeded: items', 'direct insert hits the VB001 backstop: items'
);
select is(
  public.push_item('i1', (select rev from public.vault_items where id = 'i1'), null, true) ->> 'status',
  'ok', 'tombstoning is allowed at the item limit'
);
select is(public.push_item('i3', null, '{"name":"three"}', false) ->> 'status', 'ok', 'room is available again after tombstoning');
select is(
  public.push_item('i2', (select rev from public.vault_items where id = 'i2'), '{"name":"back"}', false) ->> 'reason',
  'items', 'reviving a tombstone counts against the item limit'
);

reset role;
update private.limits set max_items = 5000, max_item_bytes = 20;
set local role authenticated;
select is(
  public.push_item('i4', null, '{"name":"this is longer than twenty bytes"}', false) ->> 'reason',
  'item_size', 'push_item reports over_budget: item_size'
);
select throws_ok(
  $$insert into public.vault_items (id, data) values ('i4', '{"name":"this is longer than twenty bytes"}')$$,
  'VB001', 'vault budget exceeded: item_size', 'direct insert hits the VB001 backstop: item_size'
);

reset role;
update private.limits set max_item_bytes = 32768, max_photo_bytes = 600;
set local role authenticated;
select is(public.push_photo('p2', 601, repeat('c', 64), false) ->> 'reason', 'photo_size', 'push_photo reports over_budget: photo_size');
select throws_ok(
  $$insert into public.vault_photos (id, bytes, sha256) values ('p2', 601, repeat('c', 64))$$,
  'VB001', 'vault budget exceeded: photo_size', 'direct insert hits the VB001 backstop: photo_size'
);

reset role;
update private.limits set max_photo_bytes = 3145728, photo_bytes = 900;
set local role authenticated;
-- p1 is live at 500 bytes.
select is(public.push_photo('p2', 401, repeat('c', 64), false) ->> 'reason', 'photo_bytes', 'push_photo reports over_budget: photo_bytes');
select throws_ok(
  $$insert into public.vault_photos (id, bytes, sha256) values ('p2', 401, repeat('c', 64))$$,
  'VB001', 'vault budget exceeded: photo_bytes', 'direct insert hits the VB001 backstop: photo_bytes'
);
select throws_ok(
  $$update public.vault_photos set bytes = 901 where id = 'p1'$$,
  'VB001', 'vault budget exceeded: photo_bytes', 'growing a live photo past the budget is refused'
);
select is(public.push_photo('p2', 400, repeat('c', 64), false) ->> 'status', 'ok', 'a photo that fits is accepted');
select is(public.push_photo('p1', null, null, true) ->> 'status', 'ok', 'tombstoning a photo is allowed at the limit');
select is(public.push_photo('p3', 500, repeat('d', 64), false) ->> 'status', 'ok', 'photo room is available again after tombstoning');
select is(public.vault_usage() ->> 'photo_bytes', '900', 'usage sums live photo bytes only');

-- ---------------------------------------------------------------------------
-- Signed-in stranger B
-- ---------------------------------------------------------------------------
reset role;
update private.limits set photo_bytes = 838860800;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-a000-00000000000b","role":"authenticated"}', true);
set local role authenticated;

select is((select count(*)::int from public.vault_items), 0, 'stranger sees none of the owner''s items');
select is((select count(*)::int from public.vault_photos), 0, 'stranger sees none of the owner''s photos');
select is((select count(*)::int from storage.objects where bucket_id = 'vault'), 0, 'stranger sees none of the owner''s objects');
select throws_ok($$select public.push_item('b1', null, '{}', false)$$, '42501', null, 'stranger cannot push an item');
select throws_ok($$select public.push_photo('b1', 10, repeat('e', 64), false)$$, '42501', null, 'stranger cannot register a photo');
select throws_ok($$select public.vault_usage()$$, '42501', null, 'stranger cannot read usage');
select throws_ok(
  $$insert into public.vault_items (id, data) values ('b1', '{}')$$,
  '42501', null, 'stranger cannot insert directly, even as their own row'
);
with u as (update public.vault_items set data = '{"hacked":true}' where id is not null returning 1)
select is((select count(*)::int from u), 0, 'stranger updates nothing');
select throws_ok(
  $$insert into storage.objects (bucket_id, name) values ('vault', '00000000-0000-4000-a000-00000000000b/b1.jpg')$$,
  '42501', null, 'stranger cannot store objects in their own folder'
);

-- ---------------------------------------------------------------------------
-- Anon, and the owner once the allowlist is cleared
-- ---------------------------------------------------------------------------
reset role;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select throws_ok($$select * from public.vault_items$$, '42501', null, 'anon cannot select');
select throws_ok($$select public.push_item('a1', null, '{}', false)$$, '42501', null, 'anon cannot push');

reset role;
select public.admin_set_owner(null);
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-a000-00000000000a","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.vault_items), 0, 'with no registered owner, nobody sees any rows');

select * from finish();
rollback;
