-- Structure: what exists, who may touch it. Nothing here writes vault rows.
begin;
create extension if not exists pgtap with schema extensions;
select plan(94);

create temp table vault_tables (s name, t name) on commit drop;
insert into vault_tables values
  ('public', 'vault_meta'), ('public', 'vault_items'), ('public', 'vault_photos'),
  ('private', 'owner'), ('private', 'limits'),
  ('private', 'claude_settings'), ('private', 'claude_requests');

-- Row level security ---------------------------------------------------------
select ok(
  (select c.relrowsecurity and c.relforcerowsecurity from pg_class c
    where c.oid = format('%I.%I', s, t)::regclass),
  format('%s.%s: RLS enabled and forced', s, t)
) from vault_tables;
select policies_are(s, t, array[]::name[], format('%s.%s: no policies, deny by default', s, t))
from vault_tables;
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'private' and c.relkind in ('r', 'p', 'v', 'm', 'f')),
  4, 'schema private holds no other table or view'
);

-- Table privileges, exact ----------------------------------------------------
select table_privs_are(
  s, t, r,
  case when r = 'service_role' and s = 'public' then array['SELECT'] else array[]::text[] end,
  format('%s on %s.%s: %s', r, s, t,
    case when r = 'service_role' and s = 'public' then 'select only' else 'nothing' end)
)
from vault_tables, unnest(array['anon', 'authenticated', 'service_role']) r;
-- table_privs_are reports named roles only. PUBLIC and column grants would not show there.
select is(
  (select count(*)::int
     from vault_tables v, aclexplode((select relacl from pg_class where oid = format('%I.%I', v.s, v.t)::regclass)) a
    where a.grantee = 0),
  0, 'no vault table is granted to PUBLIC'
);
select is(
  (select count(*)::int from pg_attribute a, vault_tables v
    where a.attrelid = format('%I.%I', v.s, v.t)::regclass and a.attacl is not null),
  0, 'no column-level grants'
);
select sequence_privs_are('private', 'rev', r, array[]::text[], r || ': nothing on private.rev')
from unnest(array['anon', 'authenticated', 'service_role']) r;
select schema_privs_are('private', 'anon', array[]::text[], 'anon: no access to schema private');
select schema_privs_are('private', 'service_role', array[]::text[], 'service_role: no access to schema private');
select schema_privs_are('private', 'authenticated', array['USAGE'], 'authenticated: usage only on schema private');

-- Functions ------------------------------------------------------------------
create temp table client_fns (sig text) on commit drop;
insert into client_fns values
  ('public.vault_open()'),
  ('public.vault_init(jsonb,text)'),
  ('public.vault_reset(uuid)'),
  ('public.vault_usage(uuid)'),
  ('public.push_item(text,bigint,jsonb,boolean,uuid)'),
  ('public.pull_items(bigint,integer,uuid)'),
  ('public.push_photo(text,integer,text,boolean,uuid)'),
  ('public.mark_photo_uploaded(text,uuid)'),
  ('public.photo_status(text[],uuid)'),
  ('public.pending_photos(text,integer,uuid)'),
  ('public.claude_state()'),
  ('public.claude_set_budget(bigint)');
create temp table expected_exec (sig regprocedure, grantee text) on commit drop;
insert into expected_exec select sig::regprocedure, 'authenticated' from client_fns;
insert into expected_exec values
  ('public.admin_set_owner(uuid)', 'service_role'),
  ('public.admin_get_owner()', 'service_role'),
  ('public.claude_reserve(uuid,text,bigint)', 'service_role'),
  ('public.claude_settle(uuid,bigint,bigint)', 'service_role'),
  ('private.is_owner()', 'authenticated'),
  ('private.can_upload(text)', 'authenticated');
-- Every function the migrations created, in either schema.
create temp view vault_fns as
  select p.oid, p.oid::regprocedure as sig, n.nspname, p.prosecdef, p.proconfig, p.proowner, p.proacl
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'private' or p.oid in (select e.sig from expected_exec e);

select results_eq(
  $$select f.sig::text, r from vault_fns f, unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, f.oid, 'EXECUTE') order by 1, 2$$,
  $$select sig::text, grantee from expected_exec order by 1, 2$$,
  'EXECUTE is held by exactly the intended role on each function, and by no role on the other helpers'
);
select is(
  (select count(*)::int from vault_fns f, aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
    where a.grantee = 0),
  0, 'no function is executable by PUBLIC'
);
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
      and p.oid not in (select e.sig from expected_exec e)
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')),
  0, 'no other security definer function is exposed in public'
);
select ok(f.prosecdef, sig || ' is security definer')
from vault_fns f where f.sig <> 'private.is_envelope(jsonb)'::regprocedure;
select is(
  (select count(*)::int from vault_fns where not coalesce(proconfig @> array['search_path=""'], false)),
  0, 'every vault function pins an empty search_path'
);
-- The tables have forced RLS and no policies, so the functions only work while their owner
-- bypasses RLS. Without this they would silently see and count zero rows.
select ok(
  (select bool_and(r.rolbypassrls) from vault_fns f join pg_roles r on r.oid = f.proowner),
  'the owner of every vault function has BYPASSRLS'
);
select is(
  (select count(*)::int from client_fns c
    where pg_get_functiondef(c.sig::regprocedure) not like '%v_uid uuid := private.require_owner();%'),
  0, 'every client function resolves and checks the caller first'
);

-- Constraints and indexes ----------------------------------------------------
select col_is_pk('public', 'vault_meta', 'owner', 'vault_meta primary key');
select col_is_pk('public', 'vault_items', array['owner', 'id'], 'vault_items primary key');
select col_is_pk('public', 'vault_photos', array['owner', 'id'], 'vault_photos primary key');
select has_index('public', 'vault_items', 'vault_items_owner_rev', array['owner', 'rev'], 'vault_items (owner, rev)');
select has_index('public', 'vault_photos', 'vault_photos_owner_rev', array['owner', 'rev'], 'vault_photos (owner, rev)');
select is(
  (select count(*)::int from pg_constraint
    where contype = 'f' and confrelid = 'auth.users'::regclass and confdeltype = 'c'
      and conrelid in ('private.owner'::regclass, 'public.vault_meta'::regclass,
                       'public.vault_items'::regclass, 'public.vault_photos'::regclass)),
  4, 'owner columns cascade from auth.users'
);
select is(
  (select to_jsonb(l) - 'singleton' from private.limits l),
  '{"photo_bytes": 838860800, "max_items": 5000, "max_item_bytes": 49152, "max_tombstone_bytes": 1024,
    "max_photo_bytes": 3145728, "max_rows": 20000}'::jsonb,
  'limits hold the default budgets'
);
select throws_ok($$insert into private.limits (singleton) values (false)$$, '23514', null, 'limits is a single row');

-- Storage --------------------------------------------------------------------
select is(
  (select row(public, file_size_limit, allowed_mime_types)::text from storage.buckets where id = 'vault'),
  row(false, 3145728::bigint, array['application/octet-stream'])::text,
  'bucket vault: private, 3 MiB limit, ciphertext content type only'
);
select ok(
  (select b.file_size_limit <= l.max_photo_bytes from storage.buckets b, private.limits l where b.id = 'vault'),
  'a pending upload is accounted at no less than the bucket allows'
);
select is(
  (select array_agg(policyname::text || ':' || cmd || ':' || roles::text order by policyname)
     from pg_policies where schemaname = 'storage' and tablename = 'objects'),
  array['holovault_objects_delete:DELETE:{authenticated}',
        'holovault_objects_insert:INSERT:{authenticated}',
        'holovault_objects_select:SELECT:{authenticated}'],
  'storage.objects has exactly the insert, select and delete vault policies, for authenticated only'
);
select ok(
  coalesce(qual, with_check) like '%bucket_id = ''vault''%'
  and coalesce(qual, with_check) like '%foldername(name))[1]%auth.uid()%'
  and coalesce(qual, with_check) like case when cmd = 'INSERT' then '%private.can_upload(name)%' else '%private.is_owner()%' end,
  policyname || ' checks bucket, folder and the private helper'
) from pg_policies where schemaname = 'storage' and tablename = 'objects';
-- AFTER matters: a BEFORE trigger would run, and take the lock, before RLS rejects a stranger.
select is(
  (select array_agg(format('%s:%s:%s:%s', t.tgname, (t.tgtype & 2 = 0)::text, t.tgfoid::regproc, t.tgenabled) order by t.tgname)
     from pg_trigger t where t.tgrelid = 'storage.objects'::regclass and t.tgname like 'holovault_%'),
  array['holovault_guard_insert:true:private.guard_vault_object:O',
        'holovault_guard_update:true:private.guard_vault_object:O'],
  'storage.objects has the commit-time guards, and they are AFTER triggers'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'storage.objects'::regclass),
  'storage.objects has RLS enabled'
);

select * from finish();
rollback;
