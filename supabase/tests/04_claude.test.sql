-- The third migration: the budget for Ask Claude, one request at a time, thirty in five minutes,
-- and what is counted. Everything runs in one transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(97);

\set A '00000000-0000-4000-a000-00000000000a'
\set B '00000000-0000-4000-a000-00000000000b'
\set opus 'claude-opus-5-6'
insert into auth.users (id, email) values (:'A', 'owner@test.invalid'), (:'B', 'stranger@test.invalid');
\set SA '00000000-0000-4000-b000-00000000000a'
\set SB '00000000-0000-4000-b000-00000000000b'
insert into auth.sessions (id, user_id) values (:'SA', :'A'), (:'SB', :'B');
-- With the account's own session, unless another claim is given. Null leaves the claim out.
create function pg_temp.act_as(p_uid text, p_session text default 'own') returns text language sql as $$
  select set_config('request.jwt.claims', json_strip_nulls(json_build_object(
    'sub', p_uid, 'role', 'authenticated', 'session_id',
    case when p_session = 'own' then replace(p_uid, '-a000-', '-b000-') else p_session end
  ))::text, true);
$$;
create function pg_temp.this_month() returns text language sql as $$
  select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
$$;
create function pg_temp.state(p_spent bigint, p_requests int, p_budget bigint default 5000000000) returns jsonb language sql as $$
  select jsonb_build_object('month', pg_temp.this_month(), 'spent', p_spent, 'requests', p_requests, 'budget', p_budget);
$$;
-- As the function calls them.
create function pg_temp.reserve(p_most bigint, p_model text default 'claude-opus-5-6') returns jsonb language sql as $$
  select public.claude_reserve('00000000-0000-4000-a000-00000000000a', p_model, p_most);
$$;
create function pg_temp.settle(p_id text, p_cost bigint) returns jsonb language sql as $$
  select public.claude_settle('00000000-0000-4000-a000-00000000000a', p_id::bigint, p_cost);
$$;
create function pg_temp.holds_lock() returns boolean language sql as $$
  select exists (
    select 1 from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
      and (l.classid::bigint << 32 | l.objid::bigint)
        = hashtextextended('holovault:00000000-0000-4000-a000-00000000000b', 0)
  );
$$;

-- ---------------------------------------------------------------------------
-- Structure
-- ---------------------------------------------------------------------------
select columns_are('private', 'claude_requests',
  array['id', 'owner', 'month', 'model', 'set_aside', 'cost', 'started_at', 'finished_at'],
  'a request is kept as who, when, which model and how much, and nothing else');
select columns_are('private', 'claude_settings', array['owner', 'budget'], 'the settings are a budget');
select is(
  (select count(*)::int from pg_constraint
    where contype = 'f' and confrelid = 'auth.users'::regclass and confdeltype = 'c'
      and conrelid in ('private.claude_settings'::regclass, 'private.claude_requests'::regclass)),
  2, 'both go with the account'
);
select sequence_privs_are('private', 'claude_requests_id_seq', r, array[]::text[], r || ': nothing on the sequence')
from unnest(array['anon', 'authenticated', 'service_role']) r;
select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'private' and table_name like 'claude_%' and data_type = 'text'
      and not exists (select 1 from pg_constraint c
        where c.contype = 'c' and c.conrelid = format('private.%I', table_name)::regclass
          and pg_get_constraintdef(c.oid) like '%' || column_name || ' ~ %')),
  0, 'every text column accepts only its own short form, so none can hold anything else'
);

-- ---------------------------------------------------------------------------
-- Who may call what
-- ---------------------------------------------------------------------------
select is(public.claude_reserve(:'A', :'opus', 5), '{"status":"not_owner"}'::jsonb, 'no registered owner: nobody may reserve');
select public.admin_set_owner(:'A');

create temp table sessions (who text, uid text) on commit drop;
insert into sessions values ('the owner', :'A'), ('a stranger', :'B');
grant select on sessions to authenticated, anon;
select pg_temp.act_as(:'A');
set local role authenticated;
select throws_ok(sql, '42501', null, 'the owner''s own session: ' || label)
from (values
  ('claude_reserve', 'select public.claude_reserve(''' || :'A' || ''', ''claude-opus-5-6'', 5)'),
  ('claude_settle', 'select public.claude_settle(''' || :'A' || ''', 1, 0)'),
  ('reading requests', 'select * from private.claude_requests'),
  ('reading settings', 'select * from private.claude_settings'),
  ('writing requests', 'delete from private.claude_requests'),
  ('writing settings', 'update private.claude_settings set budget = 1'),
  ('claude_totals', 'select private.claude_totals(''' || :'A' || ''', ''2027-01'')'),
  ('claude_month', 'select private.claude_month(now())'),
  ('require_session', 'select private.require_session(''' || :'A' || ''')')
) v (label, sql);
select is(public.claude_state(), pg_temp.state(0, 0), 'the owner reads a fresh state: five dollars, nothing spent');
reset role;
select pg_temp.act_as(:'B');
set local role authenticated;
select throws_ok('select public.claude_state()', '42501', 'not the vault owner', 'a stranger cannot read the state');
select throws_ok('select public.claude_set_budget(5)', '42501', 'not the vault owner', 'a stranger cannot set the budget');
select throws_ok('select public.claude_reserve(''' || :'B' || ''', ''claude-opus-5-6'', 5)', '42501', null, 'a stranger cannot reserve');
reset role;
set local role anon;
select throws_ok(sql, '42501', null, 'without a session: ' || sql)
from (values ('select public.claude_state()'), ('select public.claude_set_budget(5)')) v (sql);
reset role;
set local role service_role;
select throws_ok('select public.claude_state()', '42501', null, 'the secret key is not a session');
select throws_ok('select * from private.claude_requests', '42501', null, 'the secret key cannot read the table either');
select is(public.claude_reserve(:'B', :'opus', 5), '{"status":"not_owner"}'::jsonb, 'an account that is not the owner reserves nothing');
select is(public.claude_reserve(null, :'opus', 5), '{"status":"not_owner"}'::jsonb, 'nor does no account');
reset role;
select is(pg_temp.holds_lock(), false, '... and a stranger never takes a lock');
select is((select count(*)::int from private.claude_requests), 0, '... and no row was written');

-- ---------------------------------------------------------------------------
-- Only a session that still exists
-- ---------------------------------------------------------------------------
create function pg_temp.refuses(p_why text) returns setof text language sql as $$
  select throws_ok(sql, 'PT401', 'the session has ended', sql || ': refused with ' || p_why)
  from (values ('select public.claude_state()'), ('select public.claude_set_budget(50000000000)')) v (sql);
$$;
select pg_temp.act_as(:'A', null);
set local role authenticated;
select pg_temp.refuses('no session named');
reset role;
select pg_temp.act_as(:'A', 'x');
set local role authenticated;
select pg_temp.refuses('a name that is not one');
reset role;
select pg_temp.act_as(:'A', :'SB');
set local role authenticated;
select pg_temp.refuses('another account''s session');
reset role;
select pg_temp.act_as(:'A');
update auth.sessions set not_after = now() - interval '1 second' where id = :'SA';
set local role authenticated;
select pg_temp.refuses('a session past its end');
reset role;
update auth.sessions set not_after = now() + interval '1 hour' where id = :'SA';
set local role authenticated;
select is(public.claude_state(), pg_temp.state(0, 0), 'a session before its end is good');
reset role;
delete from auth.sessions where id = :'SA';
set local role authenticated;
select pg_temp.refuses('a session that was signed out');
reset role;
select is((select count(*)::int from private.claude_settings), 0, 'and no budget was written');
insert into auth.sessions (id, user_id) values (:'SA', :'A');

-- ---------------------------------------------------------------------------
-- The budget
-- ---------------------------------------------------------------------------
select pg_temp.act_as(:'A');
set local role authenticated;
select is(public.claude_set_budget(b), pg_temp.state(0, 0), 'a budget of ' || coalesce(b::text, 'null') || ' changes nothing')
from unnest(array[-1, 50000000001, null]::bigint[]) b;
select is(public.claude_set_budget(50000000000), pg_temp.state(0, 0, 50000000000), 'fifty dollars is the most');
select is(public.claude_set_budget(0), pg_temp.state(0, 0, 0), 'none at all is allowed');
select is(public.claude_set_budget(50000000001), pg_temp.state(0, 0, 0), 'a refused one leaves the last');
reset role;
select is(pg_temp.reserve(1), jsonb_build_object('status', 'budget', 'state', pg_temp.state(0, 0, 0)), 'nothing fits in nothing');

set local role authenticated;
select public.claude_set_budget(1000);
reset role;
select is(pg_temp.reserve(1001) ->> 'status', 'budget', 'one over does not fit');
select is((select count(*)::int from private.claude_requests), 0, '... and is not recorded');
select throws_ok(format('select public.claude_reserve(%L, %L, %L)', :'A', m, n), '22023', null, 'refused: ' || why)
from (values
  (:'opus', null::bigint, 'no amount'), (:'opus', 0, 'nothing'), (:'opus', -5, 'less than nothing'),
  (:'opus', 1000000000000001, 'an absurd amount'), (null, 5, 'no model'), ('a photo', 5, 'something else as the model')
) v (m, n, why);

-- ---------------------------------------------------------------------------
-- Reserve and settle
-- ---------------------------------------------------------------------------
set local role service_role;
select pg_temp.reserve(900) as r \gset
select is(:'r'::jsonb ->> 'status', 'ok', 'a request is let in');
select is(:'r'::jsonb -> 'state', pg_temp.state(900, 1, 1000), '... and counted at the most it can cost');
select :'r'::jsonb ->> 'id' as id \gset
select is(pg_temp.reserve(50), jsonb_build_object('status', 'busy', 'state', pg_temp.state(900, 1, 1000)), 'a second has to wait for it');
select is(public.claude_settle(:'B', :id, 5) ->> 'spent', '0', 'another account settles nothing of it');
select throws_ok('select pg_temp.settle(''' || :id || ''', -1)', '22023', null, 'a cost below nothing is refused');
select throws_ok('select pg_temp.settle(''' || :id || ''', 1000000000000001)', '22023', null, 'so is an absurd one');
select is(pg_temp.settle(:'id', 300), pg_temp.state(300, 1, 1000), 'its real cost takes the place of what was set aside');
select is(pg_temp.settle(:'id', 0), pg_temp.state(300, 1, 1000), 'settling again changes nothing');
select is(pg_temp.settle(:'id', null), pg_temp.state(300, 1, 1000), '... whatever it says');
select is(pg_temp.settle('999999999', 0), pg_temp.state(300, 1, 1000), 'nor does settling something else');
select is(pg_temp.settle(null, 0), pg_temp.state(300, 1, 1000), 'nor nothing');

select is(pg_temp.reserve(701) ->> 'status', 'budget', 'what is left is the budget less the real cost');
select pg_temp.reserve(700) as r \gset
select is(:'r'::jsonb -> 'state', pg_temp.state(1000, 2, 1000), 'exactly the rest fits');
select is(pg_temp.settle(:'r'::jsonb ->> 'id', 0), pg_temp.state(300, 2, 1000), 'a released one costs nothing and is still counted as a request');
select pg_temp.reserve(600) as r \gset
select is(pg_temp.settle(:'r'::jsonb ->> 'id', null), pg_temp.state(900, 3, 1000), 'with no known cost, what was set aside stays');
select is(pg_temp.settle(:'r'::jsonb ->> 'id', 0), pg_temp.state(900, 3, 1000), '... for good');
select is(pg_temp.reserve(50) ->> 'status', 'ok', '... and the next need not wait');
reset role;
select is(
  (select array_agg((cost, set_aside, finished_at is null)::text order by id) from private.claude_requests),
  array['(300,900,f)', '(0,700,f)', '(,600,f)', '(,50,t)'],
  'the record keeps both amounts'
);

-- A function that was killed: the last request above is never finished.
select is(pg_temp.reserve(10) ->> 'status', 'busy', 'an unfinished request holds up the next');
update private.claude_requests set started_at = clock_timestamp() - interval '2 minutes 55 seconds' where finished_at is null;
select is(pg_temp.reserve(10) ->> 'status', 'busy', '... for almost three minutes');
update private.claude_requests set started_at = clock_timestamp() - interval '3 minutes 1 second' where finished_at is null;
select pg_temp.reserve(10) as r \gset
select is(:'r'::jsonb ->> 'status', 'ok', '... and no longer');
select is(:'r'::jsonb -> 'state', pg_temp.state(960, 5, 1000), '... while its money stays counted');
select is(pg_temp.settle(:'r'::jsonb ->> 'id', 10), pg_temp.state(960, 5, 1000), 'an exact cost is the same figure');
select is(
  pg_temp.settle((select id::text from private.claude_requests where finished_at is null), 7),
  pg_temp.state(917, 5, 1000), 'if it does finish late, its real cost still counts'
);

-- ---------------------------------------------------------------------------
-- Thirty in five minutes
-- ---------------------------------------------------------------------------
delete from private.claude_requests;
insert into private.claude_requests (owner, month, model, set_aside, cost, started_at, finished_at)
select :'A', pg_temp.this_month(), :'opus', 1, 0, clock_timestamp() - interval '4 minutes 50 seconds', clock_timestamp()
from generate_series(1, 29);
select is(pg_temp.reserve(1) ->> 'status', 'ok', 'the thirtieth in five minutes is let in');
update private.claude_requests set finished_at = clock_timestamp() where finished_at is null;
select is(pg_temp.reserve(1) ->> 'status', 'slow_down', 'the next is not');
select is((select count(*)::int from private.claude_requests), 30, '... and is not recorded');
update private.claude_requests set started_at = clock_timestamp() - interval '5 minutes 1 second'
where id = (select min(id) from private.claude_requests);
select is(pg_temp.reserve(1) ->> 'status', 'ok', 'once the first is five minutes old, one more is');

-- ---------------------------------------------------------------------------
-- Months
-- ---------------------------------------------------------------------------
select is(private.claude_month(t::timestamptz), m, t || ' is in ' || m)
from (values
  ('2027-01-31 23:59:59+00', '2027-01'), ('2027-02-01 00:00:00+00', '2027-02'),
  ('2027-02-01 10:59:59+11', '2027-01'), ('2027-01-31 20:00:00-05', '2027-02')
) v (t, m);
set local timezone = 'Australia/Sydney';
select is(private.claude_month('2027-01-31 23:59:59+00'), '2027-01', 'whatever the session''s time zone');
reset timezone;

delete from private.claude_requests;
create function pg_temp.months_ago(n int) returns text language sql as $$
  select to_char(date_trunc('month', clock_timestamp() at time zone 'UTC') - make_interval(months => n), 'YYYY-MM');
$$;
insert into private.claude_requests (owner, month, model, set_aside, cost, started_at, finished_at)
select :'A', pg_temp.months_ago(n), :'opus', 900, 900, clock_timestamp() - make_interval(months => n), clock_timestamp()
from generate_series(1, 3) n;
insert into private.claude_requests (owner, month, model, set_aside, started_at)
values (:'A', pg_temp.months_ago(1), :'opus', 700, clock_timestamp() - interval '4 minutes') returning id as late \gset
set local role authenticated;
select is(public.claude_state(), pg_temp.state(0, 0, 1000), 'a new month starts at nothing, with the same budget');
reset role;
select is(pg_temp.reserve(1000) -> 'state', pg_temp.state(1000, 1, 1000), 'last month''s spending does not use up this month''s budget');
select is(
  (select array_agg(distinct month order by month) from private.claude_requests),
  array[pg_temp.months_ago(1), pg_temp.months_ago(0)],
  'a new request removes what is older than last month, and only that'
);
select is(pg_temp.settle(:'late', 5), pg_temp.state(1000, 1, 1000), 'one that began last month is settled in last month');
select is((select cost from private.claude_requests where id = :late), 5::bigint, '... and does get its cost');

-- ---------------------------------------------------------------------------
-- Another owner
-- ---------------------------------------------------------------------------
select public.admin_set_owner(:'B');
select is(pg_temp.reserve(1), '{"status":"not_owner"}'::jsonb, 'the previous owner reserves nothing');
select is(public.claude_reserve(:'B', :'opus', 5) -> 'state', pg_temp.state(5, 1), 'the new one starts with a budget of their own');
delete from auth.users where id in (:'A', :'B');
select is((select count(*)::int from private.claude_requests) + (select count(*)::int from private.claude_settings), 0, 'the records go with the accounts');

select * from finish();
rollback;
