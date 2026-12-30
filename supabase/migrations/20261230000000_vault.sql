-- HoloVault private cloud copy.
-- One owner account. Rows are only ever tombstoned, never hard-deleted through the API.
-- Budgets sit well under the Supabase Free quotas so sync pauses before the plan does.

-- ---------------------------------------------------------------------------
-- private: not exposed by the Data API
-- ---------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;
-- Policies call private.is_owner(), so authenticated needs to resolve names here.
-- No table in this schema is granted to any API role.
grant usage on schema private to authenticated;

create table private.owner (
  uid uuid primary key references auth.users (id) on delete cascade,
  singleton boolean not null default true unique check (singleton)
);

create table private.limits (
  singleton boolean primary key default true check (singleton),
  photo_bytes bigint not null default 838860800 check (photo_bytes >= 0),
  max_items integer not null default 5000 check (max_items >= 0),
  max_item_bytes integer not null default 32768 check (max_item_bytes >= 0),
  max_photo_bytes integer not null default 3145728 check (max_photo_bytes >= 0)
);
insert into private.limits default values;

create sequence private.rev;

alter table private.owner enable row level security;
alter table private.limits enable row level security;
revoke all on all tables in schema private from public, anon, authenticated, service_role;
revoke all on all sequences in schema private from public, anon, authenticated, service_role;

create function private.is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.owner o where o.uid = (select auth.uid()));
$$;
revoke all on function private.is_owner() from public, anon, authenticated, service_role;
grant execute on function private.is_owner() to authenticated;

-- Budgets are constants, not secrets. Read through a definer so the table stays closed.
create function private.budget(
  out photo_bytes bigint,
  out max_items integer,
  out max_item_bytes integer,
  out max_photo_bytes integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select l.photo_bytes, l.max_items, l.max_item_bytes, l.max_photo_bytes
  from private.limits l
  limit 1;
$$;
revoke all on function private.budget() from public, anon, authenticated, service_role;
grant execute on function private.budget() to authenticated;

-- One lock per owner: writes for a vault commit in rev order, so "rev > cursor" never skips a row.
create function private.lock_owner(p_uid uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  select pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('holovault:' || p_uid::text, 0)
  );
$$;
revoke all on function private.lock_owner(uuid) from public, anon, authenticated, service_role;
grant execute on function private.lock_owner(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- public tables
-- ---------------------------------------------------------------------------
create table public.vault_items (
  owner uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 64),
  rev bigint not null,
  data jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (owner, id),
  constraint vault_items_data_matches_deleted check (deleted = (data is null))
);
create index vault_items_owner_rev on public.vault_items (owner, rev);

create table public.vault_photos (
  owner uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- Becomes the object name <owner>/<id>.jpg, so keep it path-safe.
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  bytes integer not null check (bytes >= 0),
  sha256 text not null,
  rev bigint not null,
  uploaded boolean not null default false,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (owner, id),
  constraint vault_photos_live_has_content
    check (deleted or (bytes > 0 and sha256 ~ '^[0-9a-f]{64}$')),
  constraint vault_photos_deleted_not_uploaded check (not (deleted and uploaded))
);
create index vault_photos_owner_rev on public.vault_photos (owner, rev);

alter table public.vault_items enable row level security;
alter table public.vault_items force row level security;
alter table public.vault_photos enable row level security;
alter table public.vault_photos force row level security;

-- Start from nothing, whatever the project's default privileges are.
revoke all on table public.vault_items from public, anon, authenticated, service_role;
revoke all on table public.vault_photos from public, anon, authenticated, service_role;
grant select, insert, update on table public.vault_items to authenticated;
grant select, insert, update on table public.vault_photos to authenticated;
-- Read-only for admin checks. Clean-up happens by deleting the user (cascade).
grant select on table public.vault_items to service_role;
grant select on table public.vault_photos to service_role;

create policy vault_items_owner_select on public.vault_items
  for select to authenticated
  using (owner = (select auth.uid()) and (select private.is_owner()));
create policy vault_items_owner_insert on public.vault_items
  for insert to authenticated
  with check (owner = (select auth.uid()) and (select private.is_owner()));
create policy vault_items_owner_update on public.vault_items
  for update to authenticated
  using (owner = (select auth.uid()) and (select private.is_owner()))
  with check (owner = (select auth.uid()) and (select private.is_owner()));

create policy vault_photos_owner_select on public.vault_photos
  for select to authenticated
  using (owner = (select auth.uid()) and (select private.is_owner()));
create policy vault_photos_owner_insert on public.vault_photos
  for insert to authenticated
  with check (owner = (select auth.uid()) and (select private.is_owner()));
create policy vault_photos_owner_update on public.vault_photos
  for update to authenticated
  using (owner = (select auth.uid()) and (select private.is_owner()))
  with check (owner = (select auth.uid()) and (select private.is_owner()));

-- ---------------------------------------------------------------------------
-- triggers: server-assigned rev, immutable key, budget backstop
-- ---------------------------------------------------------------------------
create function private.vault_items_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lim record;
  v_live integer;
  v_becomes_live boolean := true;
begin
  if tg_op = 'UPDATE' then
    new.owner := old.owner;
    new.id := old.id;
    v_becomes_live := old.deleted;
  end if;
  perform private.lock_owner(new.owner);
  if new.deleted then
    new.data := null;
  else
    select * into v_lim from private.limits limit 1;
    if pg_catalog.octet_length(new.data::text) > v_lim.max_item_bytes then
      raise exception 'vault budget exceeded: item_size' using errcode = 'VB001';
    end if;
    if v_becomes_live then
      select count(*) into v_live
      from public.vault_items i
      where i.owner = new.owner and not i.deleted and i.id <> new.id;
      if v_live >= v_lim.max_items then
        raise exception 'vault budget exceeded: items' using errcode = 'VB001';
      end if;
    end if;
  end if;
  new.rev := pg_catalog.nextval('private.rev');
  new.updated_at := pg_catalog.now();
  return new;
end;
$$;
revoke all on function private.vault_items_guard() from public, anon, authenticated, service_role;

create trigger vault_items_guard
  before insert or update on public.vault_items
  for each row execute function private.vault_items_guard();

create function private.vault_photos_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lim record;
  v_sum bigint;
  v_check_total boolean := true;
begin
  if tg_op = 'UPDATE' then
    new.owner := old.owner;
    new.id := old.id;
    -- Recheck the total when a tombstone is revived or a live row grows, except when
    -- the row is being marked uploaded: then the true object size must be recorded.
    v_check_total := old.deleted
      or (new.bytes > old.bytes and not (new.uploaded and not old.uploaded));
  end if;
  perform private.lock_owner(new.owner);
  if new.deleted then
    new.uploaded := false;
  else
    select * into v_lim from private.limits limit 1;
    if new.bytes > v_lim.max_photo_bytes then
      raise exception 'vault budget exceeded: photo_size' using errcode = 'VB001';
    end if;
    if v_check_total then
      select coalesce(sum(p.bytes), 0) into v_sum
      from public.vault_photos p
      where p.owner = new.owner and not p.deleted and p.id <> new.id;
      if v_sum + new.bytes > v_lim.photo_bytes then
        raise exception 'vault budget exceeded: photo_bytes' using errcode = 'VB001';
      end if;
    end if;
  end if;
  new.rev := pg_catalog.nextval('private.rev');
  new.updated_at := pg_catalog.now();
  return new;
end;
$$;
revoke all on function private.vault_photos_guard() from public, anon, authenticated, service_role;

create trigger vault_photos_guard
  before insert or update on public.vault_photos
  for each row execute function private.vault_photos_guard();

-- ---------------------------------------------------------------------------
-- RPC: the sync client's write path. Security invoker, so RLS still decides.
-- ---------------------------------------------------------------------------
create function public.push_item(
  p_id text,
  p_base_rev bigint,
  p_data jsonb,
  p_deleted boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_deleted boolean := coalesce(p_deleted, false);
  v_data jsonb;
  v_row public.vault_items%rowtype;
  v_exists boolean;
  v_lim record;
  v_live integer;
  v_rev bigint;
begin
  if v_uid is null or not private.is_owner() then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  perform private.lock_owner(v_uid);
  if not v_deleted and p_data is null then
    raise exception 'data is required unless deleting' using errcode = '22023';
  end if;
  v_data := case when v_deleted then null else p_data end;

  select * into v_row from public.vault_items i where i.owner = v_uid and i.id = p_id;
  v_exists := found;

  if v_exists and v_row.rev is distinct from p_base_rev then
    if v_row.deleted = v_deleted and v_row.data is not distinct from v_data then
      return jsonb_build_object('status', 'ok', 'rev', v_row.rev);
    end if;
    return jsonb_build_object(
      'status', 'conflict',
      'rev', v_row.rev,
      'data', v_row.data,
      'deleted', v_row.deleted
    );
  end if;

  if not v_deleted then
    select * into v_lim from private.budget();
    if pg_catalog.octet_length(v_data::text) > v_lim.max_item_bytes then
      return jsonb_build_object('status', 'over_budget', 'reason', 'item_size');
    end if;
    if not v_exists or v_row.deleted then
      select count(*) into v_live
      from public.vault_items i
      where i.owner = v_uid and not i.deleted and i.id <> p_id;
      if v_live >= v_lim.max_items then
        return jsonb_build_object('status', 'over_budget', 'reason', 'items');
      end if;
    end if;
  end if;

  if not v_exists then
    insert into public.vault_items (owner, id, data, deleted)
    values (v_uid, p_id, v_data, v_deleted)
    returning rev into v_rev;
  else
    update public.vault_items i
    set data = v_data, deleted = v_deleted
    where i.owner = v_uid and i.id = p_id
    returning i.rev into v_rev;
  end if;
  return jsonb_build_object('status', 'ok', 'rev', v_rev);
end;
$$;

create function public.push_photo(
  p_id text,
  p_bytes integer,
  p_sha256 text,
  p_deleted boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_deleted boolean := coalesce(p_deleted, false);
  v_row public.vault_photos%rowtype;
  v_exists boolean;
  v_lim record;
  v_sum bigint;
  v_rev bigint;
begin
  if v_uid is null or not private.is_owner() then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  perform private.lock_owner(v_uid);

  select * into v_row from public.vault_photos p where p.owner = v_uid and p.id = p_id;
  v_exists := found;

  if v_deleted then
    if v_exists and v_row.deleted then
      return jsonb_build_object('status', 'ok', 'rev', v_row.rev, 'uploaded', false);
    end if;
    if v_exists then
      update public.vault_photos p
      set deleted = true, uploaded = false
      where p.owner = v_uid and p.id = p_id
      returning p.rev into v_rev;
    else
      insert into public.vault_photos (owner, id, bytes, sha256, deleted)
      values (v_uid, p_id, coalesce(p_bytes, 0), coalesce(p_sha256, ''), true)
      returning rev into v_rev;
    end if;
    return jsonb_build_object('status', 'ok', 'rev', v_rev, 'uploaded', false);
  end if;

  if p_bytes is null or p_bytes <= 0 or p_sha256 is null then
    raise exception 'bytes and sha256 are required to register a photo' using errcode = '22023';
  end if;

  if v_exists and not v_row.deleted then
    return jsonb_build_object(
      'status', 'ok',
      'rev', v_row.rev,
      'uploaded', v_row.uploaded,
      'bytes', v_row.bytes,
      'sha256', v_row.sha256
    );
  end if;

  select * into v_lim from private.budget();
  if p_bytes > v_lim.max_photo_bytes then
    return jsonb_build_object('status', 'over_budget', 'reason', 'photo_size');
  end if;
  select coalesce(sum(p.bytes), 0) into v_sum
  from public.vault_photos p
  where p.owner = v_uid and not p.deleted and p.id <> p_id;
  if v_sum + p_bytes > v_lim.photo_bytes then
    return jsonb_build_object('status', 'over_budget', 'reason', 'photo_bytes');
  end if;

  if v_exists then
    update public.vault_photos p
    set deleted = false, uploaded = false, bytes = p_bytes, sha256 = p_sha256
    where p.owner = v_uid and p.id = p_id
    returning p.rev into v_rev;
  else
    insert into public.vault_photos (owner, id, bytes, sha256)
    values (v_uid, p_id, p_bytes, p_sha256)
    returning rev into v_rev;
  end if;
  return jsonb_build_object(
    'status', 'ok',
    'rev', v_rev,
    'uploaded', false,
    'bytes', p_bytes,
    'sha256', p_sha256
  );
end;
$$;

create function public.mark_photo_uploaded(p_id text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.vault_photos%rowtype;
  v_size bigint;
  v_rev bigint;
begin
  if v_uid is null or not private.is_owner() then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  perform private.lock_owner(v_uid);

  select * into v_row
  from public.vault_photos p
  where p.owner = v_uid and p.id = p_id and not p.deleted;
  if not found then
    return jsonb_build_object('status', 'missing');
  end if;

  select (o.metadata ->> 'size')::bigint into v_size
  from storage.objects o
  where o.bucket_id = 'vault' and o.name = v_uid::text || '/' || p_id || '.jpg';
  if not found then
    return jsonb_build_object('status', 'missing');
  end if;
  v_size := coalesce(v_size, v_row.bytes);

  if v_row.uploaded and v_row.bytes = v_size then
    return jsonb_build_object('status', 'ok', 'rev', v_row.rev, 'bytes', v_row.bytes);
  end if;
  update public.vault_photos p
  set uploaded = true, bytes = v_size::integer
  where p.owner = v_uid and p.id = p_id
  returning p.rev into v_rev;
  return jsonb_build_object('status', 'ok', 'rev', v_rev, 'bytes', v_size);
end;
$$;

create function public.vault_usage()
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_lim record;
  v_items integer;
  v_photos integer;
  v_bytes bigint;
begin
  if v_uid is null or not private.is_owner() then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  select * into v_lim from private.budget();
  select count(*) into v_items
  from public.vault_items i where i.owner = v_uid and not i.deleted;
  select count(*), coalesce(sum(p.bytes), 0) into v_photos, v_bytes
  from public.vault_photos p where p.owner = v_uid and not p.deleted;
  return jsonb_build_object(
    'items', v_items,
    'photos', v_photos,
    'photo_bytes', v_bytes,
    'photo_budget', v_lim.photo_bytes,
    'max_items', v_lim.max_items
  );
end;
$$;

-- Provisioning hooks. Only the secret (service_role) key can reach these.
create function public.admin_set_owner(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from private.owner where uid is not null;
  if p_uid is not null then
    insert into private.owner (uid) values (p_uid);
  end if;
  return jsonb_build_object('status', 'ok', 'owner', p_uid);
end;
$$;

create function public.admin_get_owner()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.uid from private.owner o limit 1;
$$;

revoke all on function public.push_item(text, bigint, jsonb, boolean) from public, anon, authenticated, service_role;
revoke all on function public.push_photo(text, integer, text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.mark_photo_uploaded(text) from public, anon, authenticated, service_role;
revoke all on function public.vault_usage() from public, anon, authenticated, service_role;
revoke all on function public.admin_set_owner(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_get_owner() from public, anon, authenticated, service_role;
grant execute on function public.push_item(text, bigint, jsonb, boolean) to authenticated;
grant execute on function public.push_photo(text, integer, text, boolean) to authenticated;
grant execute on function public.mark_photo_uploaded(text) to authenticated;
grant execute on function public.vault_usage() to authenticated;
grant execute on function public.admin_set_owner(uuid) to service_role;
grant execute on function public.admin_get_owner() to service_role;

-- ---------------------------------------------------------------------------
-- storage: one private bucket, objects at <owner uid>/<photo id>.jpg
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vault', 'vault', false, 3145728, array['image/jpeg'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create policy holovault_objects_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'vault'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select private.is_owner())
    and exists (
      select 1
      from public.vault_photos p
      where p.owner = (select auth.uid())
        and not p.deleted
        and objects.name = p.owner::text || '/' || p.id || '.jpg'
    )
  );

create policy holovault_objects_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'vault'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select private.is_owner())
  );

create policy holovault_objects_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'vault'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select private.is_owner())
  );
-- No update policy: objects are immutable, so overwrite and upsert are refused.

notify pgrst, 'reload schema';
