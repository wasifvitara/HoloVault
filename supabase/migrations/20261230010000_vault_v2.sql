-- HoloVault private cloud copy, version 2.
-- One owner account. The phone encrypts everything first: this database only ever sees
-- ciphertext envelopes, sizes and hashes of ciphertext.
--
-- Access model: no API role may touch a vault table. Every client operation is a
-- security definer function that checks auth.uid() against private.owner before it does
-- anything else, including taking a lock. RLS is on, forced, and has no policies, so a
-- privilege granted by mistake still exposes nothing. The functions therefore depend on
-- their owner having BYPASSRLS (postgres has it; tests/01_structure checks it).

-- ---------------------------------------------------------------------------
-- private: not exposed by the Data API
-- ---------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;
-- Storage policies call two helpers in here as the signed-in user.
grant usage on schema private to authenticated;

create table private.owner (
  uid uuid primary key references auth.users (id) on delete cascade,
  singleton boolean not null default true unique check (singleton)
);

create table private.limits (
  singleton boolean primary key default true check (singleton),
  photo_bytes bigint not null default 838860800 check (photo_bytes >= 0),
  max_items integer not null default 5000 check (max_items >= 0),
  max_item_bytes integer not null default 49152 check (max_item_bytes >= 0),
  max_tombstone_bytes integer not null default 1024 check (max_tombstone_bytes >= 0),
  -- Never set this below the bucket's file_size_limit: pending uploads are accounted at it.
  max_photo_bytes integer not null default 3145728 check (max_photo_bytes >= 0),
  max_rows integer not null default 60000 check (max_rows >= 0)
);
insert into private.limits default values;

create sequence private.rev;

-- ---------------------------------------------------------------------------
-- vault tables
-- ---------------------------------------------------------------------------
create function private.is_envelope(p_data jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_data is null or jsonb_typeof(p_data) <> 'object' then false
    else p_data ?& array['v', 'n', 'c']
      and p_data - array['v', 'n', 'c'] = '{}'::jsonb
      and jsonb_typeof(p_data -> 'v') = 'number'
      and jsonb_typeof(p_data -> 'n') = 'string'
      and jsonb_typeof(p_data -> 'c') = 'string'
  end;
$$;

create table public.vault_meta (
  owner uuid primary key references auth.users (id) on delete cascade,
  epoch uuid not null default gen_random_uuid(),
  kdf jsonb not null check (jsonb_typeof(kdf) = 'object'),
  key_check text not null check (char_length(key_check) <= 200),
  created_at timestamptz not null default now()
);

create table public.vault_items (
  owner uuid not null references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  rev bigint not null,
  data jsonb not null,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (owner, id),
  constraint vault_items_envelope check (private.is_envelope(data))
);
create index vault_items_owner_rev on public.vault_items (owner, rev);

create table public.vault_photos (
  owner uuid not null references auth.users (id) on delete cascade,
  -- Also the object name: <owner>/<id>.
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  bytes integer not null,
  sha256 text not null check (char_length(sha256) <= 64),
  rev bigint not null,
  uploaded boolean not null default false,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (owner, id),
  constraint vault_photos_live_or_tombstone check (
    case when deleted then bytes = 0 and sha256 = '' and not uploaded
         else bytes > 0 and sha256 ~ '^[0-9a-f]{64}$'
    end
  )
);
create index vault_photos_owner_rev on public.vault_photos (owner, rev);

alter table private.owner enable row level security;
alter table private.owner force row level security;
alter table private.limits enable row level security;
alter table private.limits force row level security;
alter table public.vault_meta enable row level security;
alter table public.vault_meta force row level security;
alter table public.vault_items enable row level security;
alter table public.vault_items force row level security;
alter table public.vault_photos enable row level security;
alter table public.vault_photos force row level security;

-- Start from nothing, whatever the project's default privileges are.
revoke all on all tables in schema private from public, anon, authenticated, service_role;
revoke all on all sequences in schema private from public, anon, authenticated, service_role;
revoke all on table public.vault_meta, public.vault_items, public.vault_photos
  from public, anon, authenticated, service_role;
-- Read-only, for admin verification.
grant select on table public.vault_meta, public.vault_items, public.vault_photos to service_role;

-- ---------------------------------------------------------------------------
-- private helpers
-- ---------------------------------------------------------------------------
create function private.is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.owner o where o.uid = auth.uid());
$$;

create function private.require_owner()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not private.is_owner() then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- One lock per owner: writes commit in rev order, so "rev > cursor" never skips a row.
create function private.lock_owner(p_uid uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('holovault:' || p_uid::text, 0));
$$;

-- Null when p_epoch is the stored epoch, otherwise the answer to send back.
create function private.epoch_mismatch(p_uid uuid, p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_epoch uuid;
begin
  select m.epoch into v_epoch from public.vault_meta m where m.owner = p_uid;
  if v_epoch = p_epoch then
    return null;
  end if;
  return jsonb_build_object('status', 'epoch', 'epoch', v_epoch);
end;
$$;

create function private.object_exists(p_uid uuid, p_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from storage.objects o
    where o.bucket_id = 'vault' and o.name = p_uid::text || '/' || p_id
  );
$$;

-- A pending upload counts as the largest object the bucket would accept.
create function private.photo_bytes(p_uid uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(case when p.uploaded then p.bytes else l.max_photo_bytes end), 0)::bigint
  from public.vault_photos p cross join private.limits l
  where p.owner = p_uid and not p.deleted;
$$;

create function private.usage(p_uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'items', (select count(*) from public.vault_items i where i.owner = p_uid and not i.deleted),
    'item_rows', (select count(*) from public.vault_items i where i.owner = p_uid),
    'photos', (select count(*) from public.vault_photos p where p.owner = p_uid and not p.deleted),
    'photo_rows', (select count(*) from public.vault_photos p where p.owner = p_uid),
    'photo_bytes', private.photo_bytes(p_uid),
    'photo_budget', l.photo_bytes,
    'max_items', l.max_items,
    'max_rows', l.max_rows
  )
  from private.limits l;
$$;

-- For the storage INSERT policy: the name belongs to a live row of the caller that is
-- still waiting for its upload.
create function private.can_upload(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not private.is_owner() then
    return false;
  end if;
  return exists (
    select 1 from public.vault_photos p
    where p.owner = v_uid
      and p_name = v_uid::text || '/' || p.id
      and not p.deleted
      and not p.uploaded
  );
end;
$$;

-- Policies alone cannot make objects immutable. Storage evaluates them in a savepoint it
-- rolls back and then writes the row with RLS bypassed, so a tombstone can slip in between;
-- and a signed upload URL is checked when it is created, not when it is used. This trigger
-- runs in the transaction that commits the object. It takes the owner lock, which orders the
-- commit against push_photo and vault_reset, and then checks the row again.
-- It must stay an AFTER trigger: those run only once RLS has accepted the row, so a stranger
-- never reaches the lock.
create function private.guard_vault_object()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
begin
  if tg_op = 'UPDATE' then
    raise exception 'vault objects are immutable' using errcode = '42501';
  end if;
  select o.uid into v_uid from private.owner o where starts_with(new.name, o.uid::text || '/');
  if v_uid is not null then
    perform private.lock_owner(v_uid);
    perform 1 from public.vault_photos p
    where p.owner = v_uid
      and new.name = v_uid::text || '/' || p.id
      and not p.deleted
      and not p.uploaded;
    if found then
      return null;
    end if;
  end if;
  raise exception 'no photo is waiting for this object' using errcode = '42501';
end;
$$;

revoke all on all functions in schema private from public, anon, authenticated, service_role;
grant execute on function private.is_owner(), private.can_upload(text) to authenticated;

-- ---------------------------------------------------------------------------
-- client functions: vault lifecycle
-- ---------------------------------------------------------------------------
create function public.vault_open()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_meta public.vault_meta%rowtype;
begin
  select * into v_meta from public.vault_meta m where m.owner = v_uid;
  return jsonb_build_object(
    'epoch', v_meta.epoch,
    'kdf', v_meta.kdf,
    'key_check', v_meta.key_check,
    'usage', private.usage(v_uid),
    'limits', (select to_jsonb(l) - 'singleton' from private.limits l)
  );
end;
$$;

create function public.vault_init(p_kdf jsonb, p_key_check text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_meta public.vault_meta%rowtype;
  v_iterations numeric;
begin
  -- Exactly these three keys, so the row cannot be used to park arbitrary data.
  if p_kdf is null or jsonb_typeof(p_kdf) <> 'object'
     or not p_kdf ?& array['name', 'salt', 'iterations']
     or p_kdf - array['name', 'salt', 'iterations'] <> '{}'::jsonb
     or p_kdf -> 'name' <> '"PBKDF2-SHA256"'::jsonb
     or jsonb_typeof(p_kdf -> 'salt') <> 'string'
     or char_length(p_kdf ->> 'salt') not between 1 and 64
     or jsonb_typeof(p_kdf -> 'iterations') <> 'number' then
    raise exception 'invalid key derivation parameters' using errcode = '22023';
  end if;
  v_iterations := (p_kdf ->> 'iterations')::numeric;
  if v_iterations <> trunc(v_iterations) or v_iterations not between 100000 and 10000000 then
    raise exception 'invalid key derivation parameters' using errcode = '22023';
  end if;
  if p_key_check is null or char_length(p_key_check) not between 1 and 200 then
    raise exception 'invalid key check value' using errcode = '22023';
  end if;

  perform private.lock_owner(v_uid);
  select * into v_meta from public.vault_meta m where m.owner = v_uid;
  if found then
    return jsonb_build_object(
      'status', 'exists', 'epoch', v_meta.epoch, 'kdf', v_meta.kdf, 'key_check', v_meta.key_check
    );
  end if;
  insert into public.vault_meta (owner, kdf, key_check)
  values (v_uid, p_kdf, p_key_check)
  returning * into v_meta;
  return jsonb_build_object('status', 'ok', 'epoch', v_meta.epoch);
end;
$$;

create function public.vault_reset(p_epoch uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb;
  v_count bigint;
begin
  perform private.lock_owner(v_uid);
  v_stop := private.epoch_mismatch(v_uid, p_epoch);
  if v_stop is not null then
    return v_stop;
  end if;
  select count(*) into v_count
  from storage.objects o
  where o.bucket_id = 'vault' and starts_with(o.name, v_uid::text || '/');
  if v_count > 0 then
    return jsonb_build_object('status', 'objects_exist', 'count', v_count);
  end if;
  delete from public.vault_items i where i.owner = v_uid;
  delete from public.vault_photos p where p.owner = v_uid;
  delete from public.vault_meta m where m.owner = v_uid;
  return jsonb_build_object('status', 'ok');
end;
$$;

create function public.vault_usage(p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb := private.epoch_mismatch(v_uid, p_epoch);
begin
  if v_stop is not null then
    return v_stop;
  end if;
  return jsonb_build_object('status', 'ok') || private.usage(v_uid);
end;
$$;

-- ---------------------------------------------------------------------------
-- client functions: items
-- ---------------------------------------------------------------------------
create function public.push_item(
  p_id text,
  p_base_rev bigint,
  p_data jsonb,
  p_deleted boolean,
  p_epoch uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb;
  v_lim private.limits%rowtype;
  v_row public.vault_items%rowtype;
  v_exists boolean;
  v_rev bigint;
begin
  perform private.lock_owner(v_uid);
  v_stop := private.epoch_mismatch(v_uid, p_epoch);
  if v_stop is not null then
    return v_stop;
  end if;

  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{1,64}$' then
    raise exception 'invalid id' using errcode = '22023';
  end if;
  if p_deleted is null then
    raise exception 'p_deleted is required' using errcode = '22023';
  end if;
  if not private.is_envelope(p_data) then
    raise exception 'data must be an envelope with exactly v, n and c' using errcode = '22023';
  end if;

  select * into strict v_lim from private.limits;
  if octet_length(p_data::text)
     > (case when p_deleted then v_lim.max_tombstone_bytes else v_lim.max_item_bytes end) then
    return jsonb_build_object('status', 'over_budget', 'reason', 'item_size');
  end if;

  select * into v_row from public.vault_items i where i.owner = v_uid and i.id = p_id;
  v_exists := found;

  if v_exists and v_row.rev is distinct from p_base_rev then
    if v_row.deleted = p_deleted and v_row.data = p_data then
      return jsonb_build_object('status', 'ok', 'rev', v_row.rev);
    end if;
    return jsonb_build_object(
      'status', 'conflict', 'rev', v_row.rev, 'data', v_row.data, 'deleted', v_row.deleted
    );
  end if;

  if not p_deleted and (not v_exists or v_row.deleted)
     and (select count(*) from public.vault_items i where i.owner = v_uid and not i.deleted)
         >= v_lim.max_items then
    return jsonb_build_object('status', 'over_budget', 'reason', 'items');
  end if;

  if v_exists then
    update public.vault_items i
    set data = p_data, deleted = p_deleted, rev = nextval('private.rev'), updated_at = now()
    where i.owner = v_uid and i.id = p_id
    returning i.rev into v_rev;
  else
    if (select count(*) from public.vault_items i where i.owner = v_uid) >= v_lim.max_rows then
      return jsonb_build_object('status', 'over_budget', 'reason', 'rows');
    end if;
    insert into public.vault_items (owner, id, rev, data, deleted)
    values (v_uid, p_id, nextval('private.rev'), p_data, p_deleted)
    returning rev into v_rev;
  end if;
  return jsonb_build_object('status', 'ok', 'rev', v_rev);
end;
$$;

create function public.pull_items(p_after bigint, p_limit integer, p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb := private.epoch_mismatch(v_uid, p_epoch);
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 500);
begin
  if v_stop is not null then
    return v_stop;
  end if;
  return (
    with page as (
      select i.id, i.rev, i.data, i.deleted, row_number() over (order by i.rev) as n
      from public.vault_items i
      where i.owner = v_uid and i.rev > coalesce(p_after, 0)
      order by i.rev
      limit v_limit + 1
    )
    select jsonb_build_object(
      'status', 'ok',
      'rows', coalesce(
        jsonb_agg(
          jsonb_build_object('id', p.id, 'rev', p.rev, 'data', p.data, 'deleted', p.deleted)
          order by p.rev
        ) filter (where p.n <= v_limit),
        '[]'::jsonb
      ),
      'more', count(*) > v_limit
    )
    from page p
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- client functions: photos
-- ---------------------------------------------------------------------------
create function public.push_photo(
  p_id text,
  p_bytes integer,
  p_sha256 text,
  p_deleted boolean,
  p_epoch uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb;
  v_lim private.limits%rowtype;
  v_row public.vault_photos%rowtype;
  v_exists boolean;
  v_rev bigint;
begin
  perform private.lock_owner(v_uid);
  v_stop := private.epoch_mismatch(v_uid, p_epoch);
  if v_stop is not null then
    return v_stop;
  end if;

  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{1,64}$' then
    raise exception 'invalid id' using errcode = '22023';
  end if;
  if p_deleted is null then
    raise exception 'p_deleted is required' using errcode = '22023';
  end if;

  select * into v_row from public.vault_photos p where p.owner = v_uid and p.id = p_id;
  v_exists := found;

  if p_deleted then
    if not v_exists then
      return jsonb_build_object('status', 'ok', 'rev', null);
    end if;
    if private.object_exists(v_uid, p_id) then
      return jsonb_build_object('status', 'object_exists');
    end if;
    if v_row.deleted then
      return jsonb_build_object('status', 'ok', 'rev', v_row.rev);
    end if;
    update public.vault_photos p
    set deleted = true, uploaded = false, bytes = 0, sha256 = '',
        rev = nextval('private.rev'), updated_at = now()
    where p.owner = v_uid and p.id = p_id
    returning p.rev into v_rev;
    return jsonb_build_object('status', 'ok', 'rev', v_rev);
  end if;

  select * into strict v_lim from private.limits;
  if p_bytes is null or p_bytes not between 1 and v_lim.max_photo_bytes then
    return jsonb_build_object('status', 'over_budget', 'reason', 'photo_size');
  end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256 must be 64 lowercase hex characters' using errcode = '22023';
  end if;

  if v_exists and not v_row.deleted then
    if v_row.bytes = p_bytes and v_row.sha256 = p_sha256 then
      return jsonb_build_object('status', 'ok', 'rev', v_row.rev, 'uploaded', v_row.uploaded);
    end if;
    return jsonb_build_object(
      'status', 'conflict',
      'bytes', v_row.bytes, 'sha256', v_row.sha256, 'uploaded', v_row.uploaded
    );
  end if;

  if private.object_exists(v_uid, p_id) then
    return jsonb_build_object('status', 'object_exists');
  end if;
  if private.photo_bytes(v_uid) + v_lim.max_photo_bytes > v_lim.photo_bytes then
    return jsonb_build_object('status', 'over_budget', 'reason', 'photo_bytes');
  end if;

  if v_exists then
    update public.vault_photos p
    set deleted = false, uploaded = false, bytes = p_bytes, sha256 = p_sha256,
        rev = nextval('private.rev'), updated_at = now()
    where p.owner = v_uid and p.id = p_id
    returning p.rev into v_rev;
  else
    if (select count(*) from public.vault_photos p where p.owner = v_uid) >= v_lim.max_rows then
      return jsonb_build_object('status', 'over_budget', 'reason', 'rows');
    end if;
    insert into public.vault_photos (owner, id, bytes, sha256, rev)
    values (v_uid, p_id, p_bytes, p_sha256, nextval('private.rev'))
    returning rev into v_rev;
  end if;
  return jsonb_build_object('status', 'ok', 'rev', v_rev, 'uploaded', false);
end;
$$;

create function public.mark_photo_uploaded(p_id text, p_epoch uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb;
  v_row public.vault_photos%rowtype;
  v_text text;
  v_size bigint;
  v_rev bigint;
begin
  perform private.lock_owner(v_uid);
  v_stop := private.epoch_mismatch(v_uid, p_epoch);
  if v_stop is not null then
    return v_stop;
  end if;

  select * into v_row
  from public.vault_photos p
  where p.owner = v_uid and p.id = p_id and not p.deleted;
  if not found then
    return jsonb_build_object('status', 'missing');
  end if;

  select o.metadata ->> 'size' into v_text
  from storage.objects o
  where o.bucket_id = 'vault' and o.name = v_uid::text || '/' || p_id;
  if not found then
    return jsonb_build_object('status', 'missing');
  end if;
  v_size := case when v_text ~ '^[0-9]{1,18}$' then v_text::bigint end;
  if v_size is null or v_size < 1
     or v_size > (select l.max_photo_bytes from private.limits l) then
    return jsonb_build_object('status', 'invalid_object');
  end if;

  if v_row.uploaded and v_row.bytes = v_size then
    return jsonb_build_object('status', 'ok', 'rev', v_row.rev, 'bytes', v_row.bytes);
  end if;
  update public.vault_photos p
  set uploaded = true, bytes = v_size::integer, rev = nextval('private.rev'), updated_at = now()
  where p.owner = v_uid and p.id = p_id
  returning p.rev into v_rev;
  return jsonb_build_object('status', 'ok', 'rev', v_rev, 'bytes', v_size);
end;
$$;

create function public.photo_status(p_ids text[], p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_stop jsonb := private.epoch_mismatch(v_uid, p_epoch);
begin
  if v_stop is not null then
    return v_stop;
  end if;
  if p_ids is null or cardinality(p_ids) > 500 then
    raise exception 'between 0 and 500 ids are required' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'status', 'ok',
    'rows', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', p.id, 'uploaded', p.uploaded, 'deleted', p.deleted,
            'bytes', p.bytes, 'sha256', p.sha256
          ) order by p.id
        ),
        '[]'::jsonb
      )
      from public.vault_photos p
      where p.owner = v_uid and p.id = any (p_ids)
    )
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- provisioning: only the secret (service_role) key can reach these
-- ---------------------------------------------------------------------------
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

revoke all on function
  public.vault_open(),
  public.vault_init(jsonb, text),
  public.vault_reset(uuid),
  public.vault_usage(uuid),
  public.push_item(text, bigint, jsonb, boolean, uuid),
  public.pull_items(bigint, integer, uuid),
  public.push_photo(text, integer, text, boolean, uuid),
  public.mark_photo_uploaded(text, uuid),
  public.photo_status(text[], uuid),
  public.admin_set_owner(uuid),
  public.admin_get_owner()
from public, anon, authenticated, service_role;
grant execute on function
  public.vault_open(),
  public.vault_init(jsonb, text),
  public.vault_reset(uuid),
  public.vault_usage(uuid),
  public.push_item(text, bigint, jsonb, boolean, uuid),
  public.pull_items(bigint, integer, uuid),
  public.push_photo(text, integer, text, boolean, uuid),
  public.mark_photo_uploaded(text, uuid),
  public.photo_status(text[], uuid)
to authenticated;
grant execute on function public.admin_set_owner(uuid), public.admin_get_owner() to service_role;

-- ---------------------------------------------------------------------------
-- storage: one private bucket, ciphertext objects at <owner uid>/<photo id>
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vault', 'vault', false, 3145728, array['application/octet-stream'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create policy holovault_objects_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'vault'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and private.can_upload(name)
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
-- No update policy: overwrite, upsert onto an existing object, and move are refused.

create trigger holovault_guard_insert
  after insert on storage.objects
  for each row when (new.bucket_id = 'vault')
  execute function private.guard_vault_object();
-- Every overwrite gets a new version. Other bookkeeping updates by Storage stay possible.
create trigger holovault_guard_update
  after update on storage.objects
  for each row when (
    (old.bucket_id = 'vault' or new.bucket_id = 'vault')
    and (old.bucket_id, old.name, old.version) is distinct from (new.bucket_id, new.name, new.version)
  )
  execute function private.guard_vault_object();

notify pgrst, 'reload schema';
