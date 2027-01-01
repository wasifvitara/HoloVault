-- The second migration: pending_photos, single-statement readers, rotation and the row ceiling.
-- Everything runs in one transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(58);

\set A '00000000-0000-4000-a000-00000000000a'
\set B '00000000-0000-4000-a000-00000000000b'
insert into auth.users (id, email) values (:'A', 'owner@test.invalid'), (:'B', 'stranger@test.invalid');
-- One session each, with its account's id.
insert into auth.sessions (id, user_id) values (:'A', :'A'), (:'B', :'B');

-- ---------------------------------------------------------------------------
-- Structure: a reader gets its epoch and its data from one statement
-- ---------------------------------------------------------------------------
-- A race between two statements cannot be staged from here, so the bodies are checked instead.
create temp table readers (sig regprocedure) on commit drop;
insert into readers values ('public.vault_open()'), ('public.vault_usage(uuid)'),
  ('public.pull_items(bigint,integer,uuid)'), ('public.photo_status(text[],uuid)'),
  ('public.pending_photos(text,integer,uuid)');
select is(
  (select count(*)::int from regexp_split_to_table(p.prosrc, ';') part
    where part ~ 'public\.vault_|private\.(usage|photo_bytes|epoch_mismatch|object_exists)'),
  1, sig || ': exactly one statement reads the vault'
) from readers join pg_proc p on p.oid = sig;
select ok(
  p.prosrc !~ 'epoch_mismatch' and regexp_count(p.prosrc, 'public\.vault_meta') = 1,
  sig || ': no separate epoch lookup'
) from readers join pg_proc p on p.oid = sig;
-- STABLE functions, and the helpers they call, all read with the calling query's snapshot.
select is(p.provolatile, 's'::"char", sig || ' is stable') from readers join pg_proc p on p.oid = sig;
select is(p.provolatile, 's'::"char", p.oid::regprocedure || ' is stable')
from pg_proc p where p.oid in ('private.usage(uuid)'::regprocedure, 'private.photo_bytes(uuid)'::regprocedure);
select is(
  (select provolatile from pg_proc where oid = 'private.lock_owner(uuid)'::regprocedure),
  'v'::"char", 'lock_owner is volatile, so it sees a rotation it waited for'
);

-- ---------------------------------------------------------------------------
-- Row ceiling
-- ---------------------------------------------------------------------------
select is((select max_rows from private.limits), 20000, 'the row ceiling is 20000');
select col_default_is('private', 'limits', 'max_rows', '20000', '... and so is its default');

-- ---------------------------------------------------------------------------
-- Owner rotation holds the outgoing owner's lock
-- ---------------------------------------------------------------------------
create function pg_temp.holds(p_uid text) returns boolean language sql as $$
  select exists (
    select 1 from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
      and (l.classid::bigint << 32 | l.objid::bigint) = hashtextextended('holovault:' || p_uid, 0)
  );
$$;
select public.admin_set_owner(:'B');
select ok(not pg_temp.holds(:'B'), 'the first owner replaces nobody, so no lock is taken');
select public.admin_set_owner(:'A');
select ok(pg_temp.holds(:'B'), 'rotation takes the outgoing owner''s lock');
select is(public.admin_get_owner(), :'A'::uuid, 'the new owner is registered');
select throws_ok(format('select private.lock_owner(%L)', :'B'), '42501', 'not the vault owner',
  'a writer that waited through a rotation is refused once it has the lock');
select lives_ok(format('select private.lock_owner(%L)', :'A'), 'the present owner is not');

-- ---------------------------------------------------------------------------
-- pending_photos
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', json_build_object('sub', :'A', 'role', 'authenticated', 'session_id', :'A')::text, true);
set local role authenticated;
select public.vault_init('{"name":"PBKDF2-SHA256","salt":"c2FsdA==","iterations":600000}', 'kc') ->> 'epoch' as e \gset
\set none '{"status":"ok","rows":[],"more":false}'
\set sha 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
select is(public.pending_photos(null, 10, :'e'), :'none'::jsonb, 'nothing is pending in a new vault');
select public.push_photo(id, 10 + n::int, :'sha', false, :'e')
from unnest(array['p1', 'p2', 'p3', 'p4', 'p5']) with ordinality u (id, n);
select public.push_photo('p4', null, null, true, :'e');
reset role;
update public.vault_photos set uploaded = true where id = 'p2';
update public.vault_photos set updated_at = now() - interval '25 hours 0.9 seconds' where id = 'p1';
update public.vault_photos set updated_at = now() + interval '1 hour' where id = 'p5';
insert into public.vault_photos (owner, id, rev, bytes, sha256) values (:'B', 'p0', nextval('private.rev'), 1, :'sha');
set local role authenticated;
select is(
  public.pending_photos(null, 10, :'e'),
  jsonb_build_object('status', 'ok', 'more', false, 'rows', jsonb_build_array(
    jsonb_build_object('id', 'p1', 'bytes', 11, 'sha256', :'sha', 'age', 90000),
    jsonb_build_object('id', 'p3', 'bytes', 13, 'sha256', :'sha', 'age', 0),
    jsonb_build_object('id', 'p5', 'bytes', 15, 'sha256', :'sha', 'age', 0))),
  'live rows without an upload, in id order, this owner''s only, age in whole seconds and never negative'
);
create function pg_temp.page(p_after text, p_limit int, p_epoch text) returns text language sql as $$
  select (select string_agg(r ->> 'id', ',') from jsonb_array_elements(a -> 'rows') r) || ' ' || (a ->> 'more')
  from public.pending_photos(p_after, p_limit, p_epoch::uuid) a;
$$;
select is(pg_temp.page(null, 2, :'e'), 'p1,p3 true', 'first page');
select is(pg_temp.page('p3', 2, :'e'), 'p5 false', 'next page');
select is(pg_temp.page('p1', 2, :'e'), 'p3,p5 false', 'more is false on an exactly full last page');
select is(pg_temp.page('p2', null, :'e'), 'p3,p5 false', 'p_after need not be a pending id');
select is(pg_temp.page('', 0, :'e'), 'p1 true', 'p_limit is clamped up to 1');
select is(public.pending_photos('p5', 10, :'e'), :'none'::jsonb, 'after the last id');
select is(public.push_photo('p1', null, null, true, :'e') ->> 'status', 'ok', 'an abandoned registration can be tombstoned');
select is(pg_temp.page(null, 10, :'e'), 'p3,p5 false', '... and is no longer pending');
select is((public.vault_usage(:'e') ->> 'photo_bytes')::int, 12 + 2 * 3145728, '... and its budget is free');
reset role;
insert into public.vault_photos (owner, id, rev, bytes, sha256)
select :'A', 'q' || n, nextval('private.rev'), 1, :'sha' from generate_series(1, 600) n;
set local role authenticated;
select is(jsonb_array_length(public.pending_photos(null, l, :'e') -> 'rows'), 500, 'p_limit is clamped to 500, given ' || coalesce(l::text, 'null'))
from unnest(array[100000, null]) l;

-- ---------------------------------------------------------------------------
-- Objects belong to one epoch: <uid>/<epoch>/<photo id>
-- ---------------------------------------------------------------------------
create function pg_temp.put(p_name text) returns void language sql as $$
  insert into storage.objects (bucket_id, name, metadata) values ('vault', p_name, '{"size": 13}');
$$;
create function pg_temp.del(p_name text) returns int language plpgsql as $$
declare n int; begin
  perform set_config('storage.allow_delete_query', 'true', true);
  delete from storage.objects where bucket_id = 'vault' and name = p_name;
  get diagnostics n = row_count; return n; end;
$$;
create temp table wrong (name text, why text) on commit drop;
insert into wrong values
  (:'A' || '/' || gen_random_uuid() || '/p3', 'another epoch'),
  (:'A' || '/p3', 'no epoch'),
  (:'A' || '/' || :'e' || '/p1', 'a tombstoned photo'),
  (:'A' || '/' || :'e' || '/x/p3', 'a deeper folder'),
  (:'B' || '/' || :'e' || '/p3', 'another user''s folder');
grant select on wrong to authenticated;
select throws_ok(format('select pg_temp.put(%L)', name), '42501', null, 'the owner cannot store under ' || why) from wrong;
reset role;
select throws_ok(format('select pg_temp.put(%L)', name), '42501', 'no photo is waiting for this object', 'guard, RLS bypassed: not under ' || why) from wrong;
set local role authenticated;
select lives_ok(format('select pg_temp.put(%L)', :'A' || '/' || :'e' || '/p3'), 'a pending photo is stored under the current epoch');
select is(public.push_photo('p3', null, null, true, :'e'), '{"status":"object_exists"}'::jsonb, 'object_exists sees it');
select is(public.vault_reset(:'e'), '{"status":"objects_exist","count":1}'::jsonb, 'vault_reset sees it');
-- As if the vault had been replaced and this object left behind.
reset role;
update public.vault_meta set epoch = gen_random_uuid() where owner = :'A' returning epoch as e2 \gset
set local role authenticated;
select is(public.mark_photo_uploaded('p3', :'e2'), '{"status":"missing"}'::jsonb, 'an object of an old epoch does not confirm a photo');
select is(public.push_photo('p3', null, null, true, :'e2') ->> 'status', 'ok', '... nor does object_exists see it');
select throws_ok(format('select pg_temp.put(%L)', :'A' || '/' || :'e' || '/p5'), '42501', null, 'a pending photo cannot go under the old epoch');
select is(public.vault_reset(:'e2'), '{"status":"ok"}'::jsonb, 'vault_reset ignores an old epoch');
select is((select count(*)::int from storage.objects where bucket_id = 'vault'), 1, 'the owner can still see the leftover');
select set_config('request.jwt.claims', json_build_object('sub', :'B', 'role', 'authenticated', 'session_id', :'B')::text, true);
select is(pg_temp.del(:'A' || '/' || :'e' || '/p3'), 0, 'a stranger cannot delete it');
select set_config('request.jwt.claims', json_build_object('sub', :'A', 'role', 'authenticated', 'session_id', :'A')::text, true);
select is(pg_temp.del(:'A' || '/' || :'e' || '/p3'), 1, 'the owner can');

select * from finish();
rollback;
