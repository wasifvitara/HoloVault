-- HoloVault private cloud copy: fixes after review. Additive to 20261230010000_vault_v2.sql,
-- which is already applied to the hosted project and must not be edited.

-- ---------------------------------------------------------------------------
-- Row ceiling
-- ---------------------------------------------------------------------------
alter table private.limits alter column max_rows set default 20000;
update private.limits set max_rows = 20000 where singleton;

-- ---------------------------------------------------------------------------
-- Owner rotation
-- ---------------------------------------------------------------------------
-- Every writer checks the owner, then waits here. The owner can be replaced during that
-- wait, so the check is repeated once the lock is held. It must stay VOLATILE: only then
-- does the second statement see what was committed while the first one waited.
create or replace function private.lock_owner(p_uid uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('holovault:' || p_uid::text, 0));
  if not exists (select 1 from private.owner o where o.uid = p_uid) then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
end;
$$;

-- Waits for the outgoing owner's writes to finish. Any that start waiting after this are
-- refused by lock_owner, so none can commit once this has returned.
create or replace function public.admin_set_owner(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_locked uuid;
  v_owner uuid;
begin
  -- Again if another rotation finished while this one waited.
  loop
    select o.uid into v_owner from private.owner o;
    exit when v_owner is not distinct from v_locked or v_owner is null;
    -- The key private.lock_owner uses, without its owner check.
    perform pg_advisory_xact_lock(hashtextextended('holovault:' || v_owner::text, 0));
    v_locked := v_owner;
  end loop;
  delete from private.owner where uid is not null;
  if p_uid is not null then
    insert into private.owner (uid) values (p_uid);
  end if;
  return jsonb_build_object('status', 'ok', 'owner', p_uid);
end;
$$;

-- ---------------------------------------------------------------------------
-- Object names carry the epoch: <owner uid>/<epoch>/<photo id>
-- ---------------------------------------------------------------------------
-- Nothing was ever stored under the earlier <owner uid>/<photo id> names. That is checked,
-- not assumed: such an object would be invisible to every function below and could never be
-- cleared by a reset.
do $$
begin
  if exists (select 1 from storage.objects o where o.bucket_id = 'vault') then
    raise exception 'the vault bucket is not empty: remove objects stored under the earlier names first';
  end if;
end;
$$;

-- The account and the photo ids survive a reset, so without the epoch a phone one step
-- behind could delete, by name, an object of the vault that replaced its own.
-- Creating an object needs the current epoch, checked here and again by the guard trigger.
-- The policies stay as they are: insert defers to can_upload, while select and delete cover
-- the owner's folder under any epoch, so that leftovers can be cleaned up.
create or replace function private.object_exists(p_uid uuid, p_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.vault_meta m join storage.objects o
      on o.bucket_id = 'vault' and o.name = m.owner::text || '/' || m.epoch::text || '/' || p_id
    where m.owner = p_uid
  );
$$;

create or replace function private.can_upload(p_name text)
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
    select 1 from public.vault_photos p join public.vault_meta m on m.owner = p.owner
    where p.owner = v_uid
      and p_name = v_uid::text || '/' || m.epoch::text || '/' || p.id
      and not p.deleted
      and not p.uploaded
  );
end;
$$;

create or replace function private.guard_vault_object()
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
    perform 1 from public.vault_photos p join public.vault_meta m on m.owner = p.owner
    where p.owner = v_uid
      and new.name = v_uid::text || '/' || m.epoch::text || '/' || p.id
      and not p.deleted
      and not p.uploaded;
    if found then
      return null;
    end if;
  end if;
  raise exception 'no photo is waiting for this object' using errcode = '42501';
end;
$$;

-- In the next two the epoch has been checked under the lock, so p_epoch is the current one.
create or replace function public.vault_reset(p_epoch uuid)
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
  where o.bucket_id = 'vault' and starts_with(o.name, v_uid::text || '/' || p_epoch::text || '/');
  if v_count > 0 then
    return jsonb_build_object('status', 'objects_exist', 'count', v_count);
  end if;
  delete from public.vault_items i where i.owner = v_uid;
  delete from public.vault_photos p where p.owner = v_uid;
  delete from public.vault_meta m where m.owner = v_uid;
  return jsonb_build_object('status', 'ok');
end;
$$;

create or replace function public.mark_photo_uploaded(p_id text, p_epoch uuid)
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
  where o.bucket_id = 'vault' and o.name = v_uid::text || '/' || p_epoch::text || '/' || p_id;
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

-- ---------------------------------------------------------------------------
-- Items: no tombstone for an unknown id
-- ---------------------------------------------------------------------------
create or replace function public.push_item(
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

  -- Nothing to delete, so nothing to remember: a tombstone here would only use up a row.
  if p_deleted and not v_exists then
    return jsonb_build_object('status', 'ok', 'rev', null);
  end if;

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

-- ---------------------------------------------------------------------------
-- Readers: the epoch and the data come from one statement, and so from one snapshot. A
-- reset and a new vault committed in between can never be answered under the old epoch.
-- ---------------------------------------------------------------------------
create or replace function public.vault_open()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
begin
  return (
    select jsonb_build_object(
      'epoch', m.epoch,
      'kdf', m.kdf,
      'key_check', m.key_check,
      'usage', private.usage(v_uid),
      'limits', to_jsonb(l) - 'singleton'
    )
    from private.limits l left join public.vault_meta m on m.owner = v_uid
  );
end;
$$;

create or replace function public.vault_usage(p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
begin
  return (
    with vault as (
      select (select m.epoch from public.vault_meta m where m.owner = v_uid) as epoch
    )
    select case when v.epoch = p_epoch
      then jsonb_build_object('status', 'ok') || private.usage(v_uid)
      else jsonb_build_object('status', 'epoch', 'epoch', v.epoch)
    end
    from vault v
  );
end;
$$;

create or replace function public.pull_items(p_after bigint, p_limit integer, p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 500);
begin
  return (
    with vault as (
      select (select m.epoch from public.vault_meta m where m.owner = v_uid) as epoch
    ),
    page as (
      select i.id, i.rev, i.data, i.deleted, row_number() over (order by i.rev) as n
      from public.vault_items i
      where i.owner = v_uid and i.rev > coalesce(p_after, 0)
      order by i.rev
      limit v_limit + 1
    )
    select case when v.epoch = p_epoch
      then (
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
      )
      else jsonb_build_object('status', 'epoch', 'epoch', v.epoch)
    end
    from vault v
  );
end;
$$;

create or replace function public.photo_status(p_ids text[], p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_answer jsonb;
begin
  with vault as (
    select (select m.epoch from public.vault_meta m where m.owner = v_uid) as epoch
  )
  select case
    when v.epoch is distinct from p_epoch or v.epoch is null
      then jsonb_build_object('status', 'epoch', 'epoch', v.epoch)
    when cardinality(p_ids) <= 500
      then jsonb_build_object(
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
      )
  end
  into v_answer
  from vault v;
  if v_answer is null then
    raise exception 'between 0 and 500 ids are required' using errcode = '22023';
  end if;
  return v_answer;
end;
$$;

-- Registered but never confirmed. Each of these holds max_photo_bytes of the budget.
create function public.pending_photos(p_after text, p_limit integer, p_epoch uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 500);
begin
  return (
    with vault as (
      select (select m.epoch from public.vault_meta m where m.owner = v_uid) as epoch
    ),
    page as (
      select p.id, p.bytes, p.sha256,
        greatest(floor(extract(epoch from now() - p.updated_at)), 0)::bigint as age,
        row_number() over (order by p.id) as n
      from public.vault_photos p
      where p.owner = v_uid and not p.deleted and not p.uploaded
        and (p_after is null or p.id > p_after)
      order by p.id
      limit v_limit + 1
    )
    select case when v.epoch = p_epoch
      then (
        select jsonb_build_object(
          'status', 'ok',
          'rows', coalesce(
            jsonb_agg(
              jsonb_build_object('id', p.id, 'bytes', p.bytes, 'sha256', p.sha256, 'age', p.age)
              order by p.id
            ) filter (where p.n <= v_limit),
            '[]'::jsonb
          ),
          'more', count(*) > v_limit
        )
        from page p
      )
      else jsonb_build_object('status', 'epoch', 'epoch', v.epoch)
    end
    from vault v
  );
end;
$$;
revoke all on function public.pending_photos(text, integer, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.pending_photos(text, integer, uuid) to authenticated;

notify pgrst, 'reload schema';
