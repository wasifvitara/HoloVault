-- "Ask Claude" through the owner's server: the budget, and a record of what each request cost.
-- Additive: nothing here changes the vault.
--
-- The Edge Function ask-claude reserves the most a request can cost before it asks Anthropic,
-- and settles it afterwards. Only the secret key, which only the function has, can do either,
-- so a page that holds the owner's session can read the totals and change the budget, no more.
-- Kept per request: who, which month, which model, two amounts and two times. Never the photo,
-- the answer, a hash of either, or an address.
--
-- Money is in nano-dollars (1e-9 US dollars). Months are UTC, by this server's clock.

create table private.claude_settings (
  owner uuid primary key references auth.users (id) on delete cascade,
  budget bigint not null check (budget between 0 and 50000000000)
);

create table private.claude_requests (
  id bigint generated always as identity primary key,
  owner uuid not null references auth.users (id) on delete cascade,
  month text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  model text not null check (model ~ '^claude-[a-z0-9-]{1,57}$'),
  set_aside bigint not null check (set_aside > 0),
  -- What it did cost. Null while that is not known, and for good if it never is: then the
  -- amount set aside is what counts.
  cost bigint check (cost >= 0),
  started_at timestamptz not null,
  -- Null while the request is under way.
  finished_at timestamptz,
  constraint claude_requests_cost_when_finished check (cost is null or finished_at is not null)
);
create index claude_requests_owner_started on private.claude_requests (owner, started_at);

alter table private.claude_settings enable row level security;
alter table private.claude_settings force row level security;
alter table private.claude_requests enable row level security;
alter table private.claude_requests force row level security;
revoke all on table private.claude_settings, private.claude_requests
  from public, anon, authenticated, service_role;
revoke all on sequence private.claude_requests_id_seq from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- private helpers
-- ---------------------------------------------------------------------------
create function private.claude_month(p_at timestamptz)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM');
$$;

-- A request counts at its cost once that is known, and until then at what was set aside.
create function private.claude_totals(p_uid uuid, p_month text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'month', p_month,
    'spent', coalesce(sum(coalesce(r.cost, r.set_aside)), 0)::bigint,
    'requests', count(*),
    'budget', coalesce(
      (select s.budget from private.claude_settings s where s.owner = p_uid),
      5000000000
    )
  )
  from private.claude_requests r
  where r.owner = p_uid and r.month = p_month;
$$;

-- An access token stays good until it expires, an hour at most, even after its session was
-- signed out: nothing on the way here looks. These two functions decide about money, so they do.
-- Auth deletes the row when the session ends. PostgREST answers PT401 as HTTP 401, which the app
-- takes as it does an expired token.
create function private.require_session(p_uid uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from auth.sessions s
    where s.user_id = p_uid
      and s.id::text = auth.jwt() ->> 'session_id'
      and (s.not_after is null or s.not_after > now())
  ) then
    raise exception 'the session has ended' using errcode = 'PT401';
  end if;
end;
$$;

revoke all on function
  private.claude_month(timestamptz),
  private.claude_totals(uuid, text),
  private.require_session(uuid)
from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- client functions
-- ---------------------------------------------------------------------------
create function public.claude_state()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
begin
  perform private.require_session(v_uid);
  return private.claude_totals(v_uid, private.claude_month(now()));
end;
$$;

create function public.claude_set_budget(p_budget bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_owner();
begin
  perform private.lock_owner(v_uid);
  -- After the wait for the lock, in which the session could have ended.
  perform private.require_session(v_uid);
  if p_budget between 0 and 50000000000 then
    insert into private.claude_settings as s (owner, budget)
    values (v_uid, p_budget)
    on conflict (owner) do update set budget = excluded.budget;
  end if;
  return private.claude_totals(v_uid, private.claude_month(clock_timestamp()));
end;
$$;

-- ---------------------------------------------------------------------------
-- for the Edge Function: only the secret (service_role) key can reach these
-- ---------------------------------------------------------------------------
-- Requests of one owner pass through here one at a time, under the owner's lock, so two
-- instances of the function can never both be let in on the same money.
create function public.claude_reserve(p_uid uuid, p_model text, p_most bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_month text;
  v_state jsonb;
  v_id bigint;
begin
  -- Before the lock, so that a stranger never takes one.
  if p_uid is null or not exists (select 1 from private.owner o where o.uid = p_uid) then
    return jsonb_build_object('status', 'not_owner');
  end if;
  if p_model is null or p_model !~ '^claude-[a-z0-9-]{1,57}$' then
    raise exception 'invalid model' using errcode = '22023';
  end if;
  if p_most is null or p_most not between 1 and 1000000000000000 then
    raise exception 'invalid amount' using errcode = '22023';
  end if;
  begin
    perform private.lock_owner(p_uid);
  exception when insufficient_privilege then
    -- The owner was replaced while this waited.
    return jsonb_build_object('status', 'not_owner');
  end;

  -- The time once the lock is held, not when the wait for it began.
  v_now := clock_timestamp();
  v_month := private.claude_month(v_now);
  v_state := private.claude_totals(p_uid, v_month);

  -- A function that was killed never finishes its request, so after three minutes, longer
  -- than one can run, it no longer holds up the next. Its money stays counted.
  if exists (
    select 1 from private.claude_requests r
    where r.owner = p_uid and r.finished_at is null and r.started_at > v_now - interval '3 minutes'
  ) then
    return jsonb_build_object('status', 'busy', 'state', v_state);
  end if;
  if (select count(*) from private.claude_requests r
      where r.owner = p_uid and r.started_at > v_now - interval '5 minutes') >= 60 then
    return jsonb_build_object('status', 'slow_down', 'state', v_state);
  end if;
  if (v_state ->> 'spent')::bigint + p_most > (v_state ->> 'budget')::bigint then
    return jsonb_build_object('status', 'budget', 'state', v_state);
  end if;

  -- The month before this one stays, which also covers the five minutes above.
  delete from private.claude_requests r
  where r.owner = p_uid
    and r.month < private.claude_month((date_trunc('month', v_now at time zone 'UTC') - interval '1 day') at time zone 'UTC');
  insert into private.claude_requests (owner, month, model, set_aside, started_at)
  values (p_uid, v_month, p_model, p_most, v_now)
  returning id into v_id;
  return jsonb_build_object(
    'status', 'ok', 'id', v_id, 'state', private.claude_totals(p_uid, v_month)
  );
end;
$$;

-- Ends a request. A null p_cost means that what it cost is not known: the amount set aside
-- stays counted, and the next request no longer has to wait for this one.
create function public.claude_settle(p_uid uuid, p_id bigint, p_cost bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_cost not between 0 and 1000000000000000 then
    raise exception 'invalid amount' using errcode = '22023';
  end if;
  -- No lock: this is one statement on one row, and it can only match once.
  update private.claude_requests r
  set cost = p_cost, finished_at = clock_timestamp()
  where r.owner = p_uid and r.id = p_id and r.finished_at is null;
  return private.claude_totals(p_uid, private.claude_month(clock_timestamp()));
end;
$$;

revoke all on function
  public.claude_state(),
  public.claude_set_budget(bigint),
  public.claude_reserve(uuid, text, bigint),
  public.claude_settle(uuid, bigint, bigint)
from public, anon, authenticated, service_role;
grant execute on function public.claude_state(), public.claude_set_budget(bigint) to authenticated;
grant execute on function
  public.claude_reserve(uuid, text, bigint),
  public.claude_settle(uuid, bigint, bigint)
to service_role;

notify pgrst, 'reload schema';
