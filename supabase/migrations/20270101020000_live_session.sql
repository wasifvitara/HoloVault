-- A signed-out session ends at once. An access token stays good until it expires, an hour at
-- most, and nothing looked whether its session still existed: a token kept from before the owner
-- signed out could still push rows, delete objects and reset the cloud copy.
--
-- Only the two private helpers that decide who the caller is are replaced. Every client function
-- starts with require_owner, and every vault policy on storage.objects ends in is_owner, so none
-- of those, nor any grant, has to be touched. Needs private.require_session from
-- 20270101010000_claude.sql.

-- For the client functions. Who the caller is comes first, so a stranger is told the same as
-- ever, 42501, whatever their session. An owner whose session has ended gets PT401, which
-- PostgREST answers as HTTP 401, like an expired token.
create or replace function private.require_owner()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from private.owner o where o.uid = v_uid) then
    raise exception 'not the vault owner' using errcode = '42501';
  end if;
  perform private.require_session(v_uid);
  return v_uid;
end;
$$;

-- For Storage: the select and delete policies, and the insert policy through can_upload.
-- It raises for an ended session instead of answering false. False would hide the objects, and
-- "no such object" or an empty list reads as the truth about the vault. As an error Storage
-- answers 403 AccessDenied, which a client already takes for a token to refresh. Storage knows
-- 42501 and not PT401, hence the other code.
create or replace function private.is_owner()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from private.owner o where o.uid = v_uid) then
    return false;
  end if;
  perform private.require_session(v_uid);
  return true;
exception when sqlstate 'PT401' then
  raise exception 'the session has ended' using errcode = '42501';
end;
$$;
