-- The fourth migration: a token whose session has ended opens nothing, for any function a session
-- may call and for Storage. Everything runs in one transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(59);

\set A '00000000-0000-4000-a000-00000000000a'
\set B '00000000-0000-4000-a000-00000000000b'
\set S '00000000-0000-4000-b000-00000000000a'
\set T '00000000-0000-4000-b000-00000000000b'
\set sha 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
insert into auth.users (id, email) values (:'A', 'owner@test.invalid'), (:'B', 'stranger@test.invalid');
insert into auth.sessions (id, user_id) values (:'S', :'A'), (:'T', :'B');
select public.admin_set_owner(:'A');

create function pg_temp.act_as(p_uid text, p_session text) returns text language sql as $$
  select set_config('request.jwt.claims', json_strip_nulls(json_build_object(
    'sub', p_uid, 'role', 'authenticated', 'session_id', p_session))::text, true);
$$;
create function pg_temp.put(p_name text) returns void language sql as $$
  insert into storage.objects (bucket_id, name, metadata) values ('vault', p_name, '{"size": 10}');
$$;
create function pg_temp.del() returns int language plpgsql as $$
declare n int; begin
  perform set_config('storage.allow_delete_query', 'true', true);
  delete from storage.objects where bucket_id = 'vault';
  get diagnostics n = row_count; return n; end;
$$;
create function pg_temp.run(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb; begin execute p_sql into r; return r; end;
$$;

-- A vault with one item, one photo that has its object, and one that waits for it.
select pg_temp.act_as(:'A', :'S');
set local role authenticated;
select public.vault_init('{"name":"PBKDF2-SHA256","salt":"c2FsdA==","iterations":600000}', 'kc') ->> 'epoch' as e \gset
select public.push_item('i1', null, '{"v":1,"n":"n","c":"c"}', false, :'e');
select public.push_photo('p1', 10, :'sha', false, :'e');
select pg_temp.put(:'A' || '/' || :'e' || '/p1');
select public.push_photo('p2', 10, :'sha', false, :'e');
reset role;

-- One call of each that would do something if it were let in.
create temp table calls (sig regprocedure, sql text) on commit drop;
insert into calls values
  ('public.vault_open()', 'select public.vault_open()'),
  ('public.vault_init(jsonb,text)', 'select public.vault_init(''{"name":"PBKDF2-SHA256","salt":"c2FsdA==","iterations":600000}'', ''x'')'),
  ('public.vault_usage(uuid)', 'select public.vault_usage(%1$L)'),
  ('public.pull_items(bigint,integer,uuid)', 'select public.pull_items(0, 10, %1$L)'),
  ('public.photo_status(text[],uuid)', 'select public.photo_status(array[''p1''], %1$L)'),
  ('public.pending_photos(text,integer,uuid)', 'select public.pending_photos(null, 10, %1$L)'),
  ('public.claude_state()', 'select public.claude_state()'),
  ('public.claude_set_budget(bigint)', 'select public.claude_set_budget(1)'),
  ('public.push_item(text,bigint,jsonb,boolean,uuid)', 'select public.push_item(''i2'', null, ''{"v":1,"n":"n","c":"c"}'', false, %1$L)'),
  ('public.push_photo(text,integer,text,boolean,uuid)', 'select public.push_photo(''p3'', 10, repeat(''a'', 64), false, %1$L)'),
  ('public.mark_photo_uploaded(text,uuid)', 'select public.mark_photo_uploaded(''p1'', %1$L)'),
  ('public.vault_reset(uuid)', 'select public.vault_reset(%1$L)');
grant select on calls to authenticated;
select bag_eq(
  $$select sig::oid from calls$$,
  $$select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')$$,
  'these are all the functions a session may call'
);
create function pg_temp.record() returns jsonb language sql as $$
  select jsonb_build_object(
    'meta', (select jsonb_agg(to_jsonb(m)) from public.vault_meta m),
    'items', (select jsonb_agg(to_jsonb(i) order by i.id) from public.vault_items i),
    'photos', (select jsonb_agg(to_jsonb(p) order by p.id) from public.vault_photos p),
    'objects', (select jsonb_agg(o.name order by o.name) from storage.objects o),
    'budget', (select jsonb_agg(to_jsonb(s)) from private.claude_settings s));
$$;
select pg_temp.record() as before \gset

-- ---------------------------------------------------------------------------
-- Signed out
-- ---------------------------------------------------------------------------
delete from auth.sessions where id = :'S';
set local role authenticated;
select throws_ok(format(sql, :'e'), 'PT401', 'the session has ended', 'signed out: ' || sig) from calls;
select throws_ok(sql, '42501', 'the session has ended', 'signed out, Storage: ' || what)
from (values
  ('reading', 'select * from storage.objects where bucket_id = ''vault'''),
  ('reading one', format('select * from storage.objects where name = %L', :'A' || '/' || :'e' || '/p1')),
  ('deleting', 'select pg_temp.del()'),
  ('uploading', format('select pg_temp.put(%L)', :'A' || '/' || :'e' || '/p2'))
) v (what, sql);
reset role;
select is(pg_temp.record(), :'before'::jsonb, '... and nothing was changed');

-- The other ways a token can fail to name a session of its own.
insert into auth.sessions (id, user_id, not_after) values (:'S', :'A', now() - interval '1 second');
create function pg_temp.opens() returns setof text language sql as $$
  select throws_ok('select public.vault_open()', 'PT401', 'the session has ended', 'functions: ' || current_setting('test.why'))
  union all
  select throws_ok('select * from storage.objects', '42501', 'the session has ended', 'Storage: ' || current_setting('test.why'));
$$;
set local role authenticated;
set local test.why = 'a session past its end';
select pg_temp.opens();
set local test.why = 'a token that names no session';
select pg_temp.act_as(:'A', null);
select pg_temp.opens();
set local test.why = 'a name that is not one';
select pg_temp.act_as(:'A', 'x');
select pg_temp.opens();
set local test.why = 'another account''s session';
select pg_temp.act_as(:'A', :'T');
select pg_temp.opens();

-- ---------------------------------------------------------------------------
-- A stranger is told the same as ever, whatever their session
-- ---------------------------------------------------------------------------
select pg_temp.act_as(:'B', :'T');
select throws_ok(format(sql, :'e'), '42501', 'not the vault owner', 'a stranger: ' || sig) from calls;
select is((select count(*)::int from storage.objects), 0, 'a stranger sees no objects');
select pg_temp.act_as(:'B', null);
select throws_ok(format(sql, :'e'), '42501', 'not the vault owner', 'a stranger without a session: ' || sig) from calls;
select is((select count(*)::int from storage.objects), 0, 'a stranger without a session sees no objects');
reset role;

-- ---------------------------------------------------------------------------
-- A session that exists
-- ---------------------------------------------------------------------------
update auth.sessions set not_after = null where id = :'S';
select pg_temp.act_as(:'A', :'S');
set local role authenticated;
select lives_ok(format('select pg_temp.put(%L)', :'A' || '/' || :'e' || '/p2'), 'alive: uploading');
select is((select count(*)::int from storage.objects), 2, 'alive: reading');
-- The reset comes last in the list, and is refused only because there are objects.
select is(
  (select jsonb_object_agg(split_part(sig::text, '(', 1), pg_temp.run(format(sql, :'e')) ->> 'status') from calls),
  '{"vault_open":null,"vault_init":"exists","vault_usage":"ok","pull_items":"ok","photo_status":"ok","pending_photos":"ok",
    "claude_state":null,"claude_set_budget":null,"push_item":"ok","push_photo":"ok","mark_photo_uploaded":"ok",
    "vault_reset":"objects_exist"}'::jsonb,
  'alive: every function answers as it did'
);
reset role;

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select is(p.provolatile, 's'::"char", p.oid::regprocedure || ' is still stable')
from pg_proc p where p.oid in ('private.is_owner()'::regprocedure, 'private.require_owner()'::regprocedure);
-- A policy or a function that stopped going through the two helpers would let a kept token in.
select is(
  (select count(*)::int from pg_proc p where p.oid in (select sig from calls) and p.prosrc !~ 'private\.require_owner\(\)'),
  0, 'every one of the functions goes through require_owner'
);
select ok(
  (select prosrc ~ 'private\.is_owner\(\)' from pg_proc where oid = 'private.can_upload(text)'::regprocedure),
  'the insert policy goes through is_owner'
);

select * from finish();
rollback;
