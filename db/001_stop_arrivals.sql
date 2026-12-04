-- Stop arrival logging for the bus tracker.
--
-- Every GPS ping inserted into bus_locations is run through log_bus_position(),
-- which keeps a little state per bus and records:
--
--   bus_trips          one row per run: the moment the bus left its first stop
--                      (sequence 0, e.g. Atlas Athens) and when the run ended:
--                      back at that stop ('returned') or the signal went quiet
--                      for a long while ('signal_lost', e.g. parked overnight).
--   bus_stop_arrivals  one row per stop visit on that run, in order: when the
--                      bus got there and the last moment it was still there.
--                      A bus that loops campus several times before heading
--                      back gets a row for every pass.
--
-- A ping is "at" a stop when the bus is within stop_radius_m() of it. Pings come
-- about once a minute, so the straight line from the previous ping is checked
-- too and the arrival time is interpolated along it. That catches stops the bus
-- drives straight past between two pings.
--
-- The trigger never blocks an insert into bus_locations: any error inside it is
-- turned into a warning in the Postgres log.
--
-- Apply once in the Supabase SQL editor (Postgres 15+). Then fill in history:
--   select rebuild_stop_arrivals('ec979090-0c74-4675-a251-30846450fc86');

begin;

-- ---------------------------------------------------------------- tables

create table if not exists public.bus_trips (
  id             bigint generated always as identity primary key,
  bus_id         uuid        not null,
  schedule_key   text,
  origin_stop_id uuid        references public.bus_stops (id) on delete set null,
  left_origin_at timestamptz not null,
  ended_at       timestamptz,
  end_reason     text check (end_reason in ('returned', 'signal_lost')),
  created_at     timestamptz not null default now()
);

create index if not exists bus_trips_bus_left_idx on public.bus_trips (bus_id, left_origin_at desc);

create table if not exists public.bus_stop_arrivals (
  id            bigint generated always as identity primary key,
  trip_id       bigint      not null references public.bus_trips (id) on delete cascade,
  bus_id        uuid        not null,
  stop_id       uuid        references public.bus_stops (id) on delete set null,
  stop_name     text        not null,
  schedule_key  text,
  arrived_at    timestamptz not null,
  departed_at   timestamptz not null,
  created_at    timestamptz not null default now()
);

create index if not exists bus_stop_arrivals_trip_idx on public.bus_stop_arrivals (trip_id, arrived_at);
create index if not exists bus_stop_arrivals_bus_arrived_idx on public.bus_stop_arrivals (bus_id, arrived_at desc);
create index if not exists bus_stops_bus_idx on public.bus_stops (bus_id);

-- One row per bus: what the last ping looked like, so the next can be compared.
create table if not exists public.bus_tracking_state (
  bus_id          uuid primary key,
  last_lat        double precision,
  last_lng        double precision,
  last_at         timestamptz,
  at_origin       boolean not null default false,
  last_origin_at  timestamptz,
  origin_stop_id  uuid,
  trip_id         bigint references public.bus_trips (id) on delete set null,
  visit_id        bigint references public.bus_stop_arrivals (id) on delete set null,
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------- settings

-- How close counts as "at the stop".
create or replace function public.stop_radius_m() returns double precision
language sql immutable as $$ select 50.0::double precision $$;

-- Longest gap between pings still drawn as one straight stretch of driving.
create or replace function public.max_ping_gap() returns interval
language sql immutable as $$ select interval '5 minutes' $$;

-- Silence this long ends the run (bus parked, tracker off).
create or replace function public.trip_idle_gap() returns interval
language sql immutable as $$ select interval '30 minutes' $$;

-- ---------------------------------------------------------------- helpers

-- Metres between two points.
create or replace function public.geo_meters(lat1 double precision, lng1 double precision,
                                              lat2 double precision, lng2 double precision)
returns double precision language sql immutable as $$
  select 2 * 6371000 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
  ))
$$;

-- Where along the segment a->b the point p comes closest (t from 0 to 1), and
-- how many metres away it is there.
create or replace function public.geo_segment_touch(alat double precision, alng double precision,
                                                     blat double precision, blng double precision,
                                                     plat double precision, plng double precision,
                                                     out t double precision, out meters double precision)
language plpgsql immutable as $$
declare
  k     double precision := cos(radians((alat + blat) / 2)) * 111320.0;
  a_x   double precision := alng * k;   a_y double precision := alat * 110540.0;
  b_x   double precision := blng * k;   b_y double precision := blat * 110540.0;
  p_x   double precision := plng * k;   p_y double precision := plat * 110540.0;
  d_x   double precision := b_x - a_x;  d_y double precision := b_y - a_y;
  len2  double precision := d_x * d_x + d_y * d_y;
begin
  if len2 = 0 then
    t := 0;
  else
    t := greatest(0, least(1, ((p_x - a_x) * d_x + (p_y - a_y) * d_y) / len2));
  end if;
  meters := sqrt(power(a_x + d_x * t - p_x, 2) + power(a_y + d_y * t - p_y, 2));
end $$;

-- Weekday 6:00-19:30 Mon-Fri, Weekend 6:00-19:30 Sat-Sun, Nights from 19:30
-- Thu/Fri/Sat until 6:00, Eastern time; the next service outside those hours.
-- Same rule as the web page.
create or replace function public.schedule_at(at timestamptz) returns text
language plpgsql stable as $$
declare
  local timestamp := at at time zone 'America/New_York';
  dow   int := extract(dow from local);
  mins  int := extract(hour from local) * 60 + extract(minute from local);
begin
  if mins < 360 then
    return case when ((dow + 6) % 7) in (4, 5, 6) then 'atlas-nights'
                when dow in (0, 6) then 'atlas-weekend' else 'atlas-weekday' end;
  elsif mins < 1170 then
    return case when dow in (0, 6) then 'atlas-weekend' else 'atlas-weekday' end;
  else
    return case when dow in (4, 5, 6) then 'atlas-nights'
                when ((dow + 1) % 7) in (0, 6) then 'atlas-weekend' else 'atlas-weekday' end;
  end if;
end $$;

-- Closes a run. A run that never reached a stop is just deleted.
create or replace function public.end_trip(p_trip bigint, p_at timestamptz, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_trip is null then
    return;
  end if;
  if exists (select 1 from public.bus_stop_arrivals where trip_id = p_trip) then
    update public.bus_trips set ended_at = p_at, end_reason = p_reason
     where id = p_trip and ended_at is null;
  else
    delete from public.bus_trips where id = p_trip;
  end if;
end $$;

-- ---------------------------------------------------------------- core

create or replace function public.log_bus_position(p_bus uuid, p_lat double precision,
                                                    p_lng double precision, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  st            public.bus_tracking_state%rowtype;
  trip          public.bus_trips%rowtype;
  visit         public.bus_stop_arrivals%rowtype;
  hit           record;
  origin        record;
  have_prev     boolean;
  inside_origin boolean;
  hit_at        timestamptz;
  schedule      text;
begin
  -- Only buses that have stops are tracked.
  if not exists (select 1 from public.bus_stops where bus_id = p_bus and not coalesce(is_waypoint, false)) then
    return;
  end if;

  insert into public.bus_tracking_state (bus_id) values (p_bus) on conflict do nothing;
  select * into st from public.bus_tracking_state where bus_id = p_bus for update;

  -- Ignore repeats and pings that arrive out of order.
  if st.last_at is not null and p_at <= st.last_at then
    return;
  end if;

  if st.trip_id is not null then
    select * into trip from public.bus_trips where id = st.trip_id and ended_at is null;
  end if;

  -- Long silence: the run ended when the signal stopped.
  if trip.id is not null and p_at - st.last_at > public.trip_idle_gap() then
    perform public.end_trip(trip.id, st.last_at, 'signal_lost');
    trip := null;
  end if;

  have_prev := st.last_at is not null and p_at - st.last_at <= public.max_ping_gap();
  schedule := coalesce(trip.schedule_key, public.schedule_at(p_at));

  -- The first stop (sequence 0) is the origin. Prefer this run's schedule's copy.
  select s.id,
         public.geo_meters(p_lat, p_lng, s.latitude::double precision, s.longitude::double precision) as meters
    into origin
    from public.bus_stops s
   where s.bus_id = p_bus and s.sequence = 0 and not coalesce(s.is_waypoint, false)
   order by (s.schedule_key = schedule) desc, 2
   limit 1;
  inside_origin := coalesce(origin.meters <= public.stop_radius_m(), false);

  -- Back at the origin after a run: it's over.
  if inside_origin and trip.id is not null then
    perform public.end_trip(trip.id, p_at, 'returned');
    trip := null;
  end if;

  -- Just pulled away from the origin: a run starts at the last ping there.
  if not inside_origin and st.at_origin and st.last_origin_at is not null
     and p_at - st.last_origin_at <= public.trip_idle_gap() then
    insert into public.bus_trips (bus_id, schedule_key, origin_stop_id, left_origin_at)
    values (p_bus, public.schedule_at(st.last_origin_at), st.origin_stop_id, st.last_origin_at)
    returning * into trip;
    st.visit_id := null;
  end if;

  if trip.id is null then
    st.visit_id := null;
  elsif st.visit_id is not null then
    select * into visit from public.bus_stop_arrivals where id = st.visit_id and trip_id = trip.id;
  end if;

  -- Stops reached on this run, by this ping or along the line from the last
  -- one, in the order the bus reached them.
  if trip.id is not null then
    for hit in
      select * from (
        select distinct on (s.latitude, s.longitude)
               s.id, s.name, s.schedule_key, s.latitude, s.longitude, touch.t
          from public.bus_stops s
          cross join lateral (
            select g.t, g.meters
              from public.geo_segment_touch(st.last_lat, st.last_lng, p_lat, p_lng,
                                            s.latitude::double precision, s.longitude::double precision) g
             where have_prev
            union all
            select 1::double precision,
                   public.geo_meters(p_lat, p_lng, s.latitude::double precision, s.longitude::double precision)
             where not have_prev
          ) touch
         where s.bus_id = p_bus
           and not coalesce(s.is_waypoint, false)
           and s.sequence <> 0
           and touch.meters <= public.stop_radius_m()
         order by s.latitude, s.longitude, (s.schedule_key = trip.schedule_key) desc
      ) hits
      order by hits.t
    loop
      hit_at := case when have_prev then st.last_at + (p_at - st.last_at) * hit.t else p_at end;

      -- Still at the same stop as the last ping: just extend the visit.
      if visit.id is not null
         and exists (select 1 from public.bus_stops v
                      where v.id = visit.stop_id and v.latitude = hit.latitude and v.longitude = hit.longitude)
         and hit_at - visit.departed_at <= public.max_ping_gap() then
        update public.bus_stop_arrivals set departed_at = greatest(departed_at, hit_at)
         where id = visit.id
        returning * into visit;
      else
        insert into public.bus_stop_arrivals
               (trip_id, bus_id, stop_id, stop_name, schedule_key, arrived_at, departed_at)
        values (trip.id, p_bus, hit.id, hit.name, hit.schedule_key, hit_at, hit_at)
        returning * into visit;
      end if;
      st.visit_id := visit.id;

      -- A stop that only one schedule has tells us which route this run is.
      if trip.schedule_key is distinct from hit.schedule_key
         and (select count(distinct s.schedule_key) from public.bus_stops s
               where s.bus_id = p_bus and s.latitude = hit.latitude and s.longitude = hit.longitude) = 1 then
        update public.bus_trips set schedule_key = hit.schedule_key where id = trip.id;
        trip.schedule_key := hit.schedule_key;
      end if;
    end loop;
  end if;

  update public.bus_tracking_state
     set last_lat       = p_lat,
         last_lng       = p_lng,
         last_at        = p_at,
         at_origin      = inside_origin,
         last_origin_at = case when inside_origin then p_at else st.last_origin_at end,
         origin_stop_id = case when inside_origin then origin.id else st.origin_stop_id end,
         trip_id        = trip.id,
         visit_id       = st.visit_id,
         updated_at     = now()
   where bus_id = p_bus;
end $$;

-- ---------------------------------------------------------------- trigger

create or replace function public.bus_locations_log_stops() returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform public.log_bus_position(new.bus_id, new.latitude::double precision,
                                    new.longitude::double precision, new.recorded_at);
  exception when others then
    raise warning 'stop logging skipped for bus % at %: %', new.bus_id, new.recorded_at, sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists bus_locations_log_stops on public.bus_locations;
create trigger bus_locations_log_stops
  after insert on public.bus_locations
  for each row execute function public.bus_locations_log_stops();

-- ---------------------------------------------------------------- backfill

-- Clears one bus's log and replays its whole bus_locations history in order.
create or replace function public.rebuild_stop_arrivals(p_bus uuid) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  n integer := 0;
begin
  delete from public.bus_tracking_state where bus_id = p_bus;
  delete from public.bus_trips where bus_id = p_bus;
  for r in
    select latitude, longitude, recorded_at from public.bus_locations
     where bus_id = p_bus order by recorded_at
  loop
    perform public.log_bus_position(p_bus, r.latitude::double precision,
                                    r.longitude::double precision, r.recorded_at);
    n := n + 1;
  end loop;
  return n;
end $$;

revoke all on function public.rebuild_stop_arrivals(uuid) from public, anon, authenticated;
revoke all on function public.log_bus_position(uuid, double precision, double precision, timestamptz)
  from public, anon, authenticated;
revoke all on function public.end_trip(bigint, timestamptz, text) from public, anon, authenticated;

-- ---------------------------------------------------------------- views

-- Every leg of every run, in order: origin -> first stop, stop -> next stop,
-- and last stop -> origin when the run ended back there. Minutes are the time
-- on the road (leaving one stop to arriving at the next), not time spent at stops.
create or replace view public.bus_leg_times
with (security_invoker = true) as
with ordered as (
  select a.bus_id, a.trip_id, t.schedule_key, t.left_origin_at,
         a.stop_name, a.arrived_at, a.departed_at,
         lag(a.stop_name)   over w as prev_stop,
         lag(a.departed_at) over w as prev_departed
    from public.bus_stop_arrivals a
    join public.bus_trips t on t.id = a.trip_id
  window w as (partition by a.trip_id order by a.arrived_at)
), legs as (
  select bus_id, trip_id, schedule_key,
         coalesce(prev_stop, 'origin') as from_stop,
         stop_name as to_stop,
         coalesce(prev_departed, left_origin_at) as left_at,
         arrived_at
    from ordered
  union all
  select t.bus_id, t.id, t.schedule_key, last.stop_name, 'origin', last.departed_at, t.ended_at
    from public.bus_trips t
    cross join lateral (
      select stop_name, departed_at from public.bus_stop_arrivals
       where trip_id = t.id order by arrived_at desc limit 1
    ) last
   where t.end_reason = 'returned'
)
select *, round((extract(epoch from arrived_at - left_at) / 60.0)::numeric, 1) as minutes from legs;

-- Typical minutes per leg, ready for the timeline.
create or replace view public.bus_leg_summary
with (security_invoker = true) as
select bus_id, schedule_key, from_stop, to_stop,
       count(*) as runs,
       round(percentile_cont(0.5) within group (order by minutes)::numeric, 1) as median_minutes,
       round(percentile_cont(0.9) within group (order by minutes)::numeric, 1) as p90_minutes
  from public.bus_leg_times
 where minutes > 0 and minutes < 60
 group by 1, 2, 3, 4;

-- ---------------------------------------------------------------- access

-- The page may read the log; only the trigger writes it.
alter table public.bus_trips          enable row level security;
alter table public.bus_stop_arrivals  enable row level security;
alter table public.bus_tracking_state enable row level security;

drop policy if exists "read trips" on public.bus_trips;
create policy "read trips" on public.bus_trips for select to anon, authenticated using (true);
drop policy if exists "read arrivals" on public.bus_stop_arrivals;
create policy "read arrivals" on public.bus_stop_arrivals for select to anon, authenticated using (true);

grant select on public.bus_trips, public.bus_stop_arrivals, public.bus_leg_times, public.bus_leg_summary
  to anon, authenticated;

commit;
