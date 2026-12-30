-- Structure: what exists, who may touch it. Nothing here writes vault rows.
begin;
create extension if not exists pgtap with schema extensions;
select plan(63);

-- Row level security ---------------------------------------------------------
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.vault_items'::regclass),
  'vault_items: RLS enabled and forced'
);
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.vault_photos'::regclass),
  'vault_photos: RLS enabled and forced'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'private.owner'::regclass),
  'private.owner: RLS enabled'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'private.limits'::regclass),
  'private.limits: RLS enabled'
);
-- The budget backstop counts rows inside a definer trigger. Under forced RLS that only
-- works while the table owner bypasses RLS. If this fails on a hosted project, the
-- backstop would silently count zero.
select ok(
  (select r.rolbypassrls or r.rolsuper
     from pg_class c join pg_roles r on r.oid = c.relowner
    where c.oid = 'public.vault_items'::regclass),
  'table owner bypasses RLS so the budget backstop can count rows'
);

-- Policies -------------------------------------------------------------------
select policies_are(
  'public', 'vault_items',
  array['vault_items_owner_select', 'vault_items_owner_insert', 'vault_items_owner_update'],
  'vault_items has exactly the select, insert and update owner policies'
);
select policies_are(
  'public', 'vault_photos',
  array['vault_photos_owner_select', 'vault_photos_owner_insert', 'vault_photos_owner_update'],
  'vault_photos has exactly the select, insert and update owner policies'
);
select policy_roles_are('public', 'vault_items', 'vault_items_owner_select', array['authenticated']);
select policy_roles_are('public', 'vault_items', 'vault_items_owner_insert', array['authenticated']);
select policy_roles_are('public', 'vault_items', 'vault_items_owner_update', array['authenticated']);
select policy_roles_are('public', 'vault_photos', 'vault_photos_owner_select', array['authenticated']);
select policy_roles_are('public', 'vault_photos', 'vault_photos_owner_insert', array['authenticated']);
select policy_roles_are('public', 'vault_photos', 'vault_photos_owner_update', array['authenticated']);
select policy_cmd_is('public', 'vault_items', 'vault_items_owner_select', 'select', 'vault_items_owner_select is a select policy');
select policy_cmd_is('public', 'vault_items', 'vault_items_owner_insert', 'insert', 'vault_items_owner_insert is a insert policy');
select policy_cmd_is('public', 'vault_items', 'vault_items_owner_update', 'update', 'vault_items_owner_update is a update policy');
select is(
  (select count(*)::int from pg_policies
    where schemaname = 'public' and tablename in ('vault_items', 'vault_photos')
      and (qual is null or qual not like '%is_owner%' or qual not like '%auth.uid()%')
      and cmd <> 'INSERT'),
  0,
  'every select and update policy checks both the row owner and the owner allowlist'
);
select is(
  (select count(*)::int from pg_policies
    where schemaname = 'public' and tablename in ('vault_items', 'vault_photos')
      and cmd in ('INSERT', 'UPDATE')
      and (with_check is null or with_check not like '%is_owner%' or with_check not like '%auth.uid()%')),
  0,
  'every insert and update policy has a with check on owner and allowlist'
);
select policies_are('private', 'owner', array[]::text[], 'private.owner has no policies');
select policies_are('private', 'limits', array[]::text[], 'private.limits has no policies');

-- Table privileges -----------------------------------------------------------
select table_privs_are('public', 'vault_items', 'anon', array[]::text[], 'anon: nothing on vault_items');
select table_privs_are('public', 'vault_photos', 'anon', array[]::text[], 'anon: nothing on vault_photos');
select table_privs_are(
  'public', 'vault_items', 'authenticated', array['SELECT', 'INSERT', 'UPDATE'],
  'authenticated: select, insert, update only on vault_items (no delete, truncate, references, trigger)'
);
select table_privs_are(
  'public', 'vault_photos', 'authenticated', array['SELECT', 'INSERT', 'UPDATE'],
  'authenticated: select, insert, update only on vault_photos'
);
select table_privs_are('public', 'vault_items', 'service_role', array['SELECT'], 'service_role: read only on vault_items');
select table_privs_are('public', 'vault_photos', 'service_role', array['SELECT'], 'service_role: read only on vault_photos');
select table_privs_are('private', 'owner', 'anon', array[]::text[], 'anon: nothing on private.owner');
select table_privs_are('private', 'owner', 'authenticated', array[]::text[], 'authenticated: nothing on private.owner');
select table_privs_are('private', 'owner', 'service_role', array[]::text[], 'service_role: nothing on private.owner');
select table_privs_are('private', 'limits', 'anon', array[]::text[], 'anon: nothing on private.limits');
select table_privs_are('private', 'limits', 'authenticated', array[]::text[], 'authenticated: nothing on private.limits');
select table_privs_are('private', 'limits', 'service_role', array[]::text[], 'service_role: nothing on private.limits');
select sequence_privs_are('private', 'rev', 'authenticated', array[]::text[], 'authenticated: nothing on private.rev');
select sequence_privs_are('private', 'rev', 'anon', array[]::text[], 'anon: nothing on private.rev');
select schema_privs_are('private', 'anon', array[]::text[], 'anon: no access to schema private');
select schema_privs_are('private', 'service_role', array[]::text[], 'service_role: no access to schema private');
select schema_privs_are('private', 'authenticated', array['USAGE'], 'authenticated: usage only on schema private');

-- Function privileges --------------------------------------------------------
select function_privs_are('public', 'push_item', array['text', 'bigint', 'jsonb', 'boolean'], 'authenticated', array['EXECUTE']);
select function_privs_are('public', 'push_item', array['text', 'bigint', 'jsonb', 'boolean'], 'anon', array[]::text[]);
select function_privs_are('public', 'push_photo', array['text', 'integer', 'text', 'boolean'], 'authenticated', array['EXECUTE']);
select function_privs_are('public', 'push_photo', array['text', 'integer', 'text', 'boolean'], 'anon', array[]::text[]);
select function_privs_are('public', 'mark_photo_uploaded', array['text'], 'authenticated', array['EXECUTE']);
select function_privs_are('public', 'mark_photo_uploaded', array['text'], 'anon', array[]::text[]);
select function_privs_are('public', 'vault_usage', array[]::text[], 'authenticated', array['EXECUTE']);
select function_privs_are('public', 'vault_usage', array[]::text[], 'anon', array[]::text[]);
select function_privs_are('public', 'admin_set_owner', array['uuid'], 'service_role', array['EXECUTE']);
select function_privs_are('public', 'admin_set_owner', array['uuid'], 'authenticated', array[]::text[], 'authenticated cannot execute admin_set_owner');
select function_privs_are('public', 'admin_set_owner', array['uuid'], 'anon', array[]::text[], 'anon cannot execute admin_set_owner');
select function_privs_are('public', 'admin_get_owner', array[]::text[], 'authenticated', array[]::text[], 'authenticated cannot execute admin_get_owner');
select function_privs_are('public', 'admin_get_owner', array[]::text[], 'anon', array[]::text[], 'anon cannot execute admin_get_owner');
select function_privs_are('private', 'is_owner', array[]::text[], 'anon', array[]::text[], 'anon cannot execute is_owner');
select function_privs_are('private', 'is_owner', array[]::text[], 'authenticated', array['EXECUTE']);

select is_definer('private', 'is_owner', array[]::text[]);
select isnt_definer('public', 'push_item', array['text', 'bigint', 'jsonb', 'boolean']);
select isnt_definer('public', 'push_photo', array['text', 'integer', 'text', 'boolean']);
select isnt_definer('public', 'mark_photo_uploaded', array['text']);
select isnt_definer('public', 'vault_usage', array[]::text[]);
select is(
  (select count(*)::int
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'private'
           or (n.nspname = 'public' and p.proname in
               ('push_item', 'push_photo', 'mark_photo_uploaded', 'vault_usage', 'admin_set_owner', 'admin_get_owner')))
      and not coalesce(p.proconfig @> array['search_path=""'], false)),
  0,
  'every vault function pins an empty search_path'
);

-- Triggers -------------------------------------------------------------------
select has_trigger('public', 'vault_items', 'vault_items_guard', 'vault_items has its guard trigger');
select has_trigger('public', 'vault_photos', 'vault_photos_guard', 'vault_photos has its guard trigger');

-- Storage --------------------------------------------------------------------
select is(
  (select row(public, file_size_limit, allowed_mime_types)::text from storage.buckets where id = 'vault'),
  row(false, 3145728::bigint, array['image/jpeg'])::text,
  'bucket vault: private, 3 MiB limit, JPEG only'
);
select is(
  (select array_agg(policyname::text || ':' || cmd order by policyname)
     from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and policyname like 'holovault_%'),
  array['holovault_objects_delete:DELETE', 'holovault_objects_insert:INSERT', 'holovault_objects_select:SELECT'],
  'storage.objects has the insert, select and delete vault policies'
);
select is(
  (select count(*)::int from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and (cmd in ('UPDATE', 'ALL') or roles && array['anon', 'public']::name[])),
  0,
  'storage.objects: no update policy and nothing for anon or public'
);

select * from finish();
rollback;
