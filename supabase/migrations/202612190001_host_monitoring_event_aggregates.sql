-- Issue #274 (B3): Host監視イベントの全周ページング是正のための集計 RPC。
-- /hosts と /incidents はホスト別集計 (warning 件数・最新イベント・総件数) しか
-- 使わないため、生行を返さない集計 RPC を追加する。履歴 Overlay は
-- heartbeat_gap_detected だけが必要なため、種別を絞った RPC を追加する。
-- 既存 get_host_monitoring_events_v2 は残し、コード側は本 RPC が無い DB では
-- 従来経路へフォールバックする (デプロイ順序に依存しない)。

create or replace function public.get_host_monitoring_summary_v1(
  p_range text,
  p_server_id text default null
)
returns table (
  host_id uuid,
  server_id text,
  host_display_name text,
  event_count bigint,
  warning_count bigint,
  latest_event_id bigint,
  latest_occurred_at timestamptz,
  latest_event_type text,
  latest_severity text,
  latest_from_value text,
  latest_to_value text,
  latest_numeric_value bigint
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_interval interval;
begin
  v_interval := case p_range
    when '1h' then interval '1 hour'
    when '6h' then interval '6 hours'
    when '24h' then interval '24 hours'
    when '7d' then interval '7 days'
    when '30d' then interval '30 days'
    else null
  end;
  if v_interval is null then raise exception 'invalid range'; end if;

  if p_server_id is not null and (
    char_length(p_server_id) < 1 or char_length(p_server_id) > 64
    or p_server_id !~ '^[A-Za-z0-9._-]{1,64}$'
    or p_server_id ~ '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
  ) then raise exception 'invalid server id'; end if;

  return query
  with ranged as (
    select events.id, events.host_id, events.occurred_at, events.event_type,
      events.severity, events.from_value, events.to_value, events.numeric_value
    from public.host_monitoring_events as events
    join public.hosts as hosts on hosts.id = events.host_id
    where events.occurred_at >= clock_timestamp() - v_interval
      and (p_server_id is null or hosts.server_id = p_server_id)
  ), counts as (
    select ranged.host_id,
      count(*) as event_count,
      count(*) filter (where ranged.severity = 'warning') as warning_count
    from ranged
    group by ranged.host_id
  ), latest as (
    select distinct on (ranged.host_id)
      ranged.host_id, ranged.id, ranged.occurred_at, ranged.event_type,
      ranged.severity, ranged.from_value, ranged.to_value, ranged.numeric_value
    from ranged
    order by ranged.host_id, ranged.occurred_at desc, ranged.id desc
  )
  select hosts.id, hosts.server_id, hosts.display_name,
    coalesce(counts.event_count, 0),
    coalesce(counts.warning_count, 0),
    latest.id, latest.occurred_at, latest.event_type, latest.severity,
    latest.from_value, latest.to_value, latest.numeric_value
  from public.hosts as hosts
  left join counts on counts.host_id = hosts.id
  left join latest on latest.host_id = hosts.id
  where p_server_id is null or hosts.server_id = p_server_id
  order by hosts.server_id;
end;
$$;

revoke all on function public.get_host_monitoring_summary_v1(text,text)
  from public, anon, authenticated;
grant execute on function public.get_host_monitoring_summary_v1(text,text)
  to service_role;

create or replace function public.get_host_monitoring_gap_events_v1(
  p_range text,
  p_server_id text default null,
  p_before_at timestamptz default null,
  p_before_id bigint default null,
  p_limit integer default 500
)
returns table (
  event_id bigint,
  host_id uuid,
  server_id text,
  host_display_name text,
  occurred_at timestamptz,
  event_type text,
  severity text,
  from_value text,
  to_value text,
  numeric_value bigint
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_interval interval;
  v_limit integer;
begin
  v_interval := case p_range
    when '1h' then interval '1 hour'
    when '6h' then interval '6 hours'
    when '24h' then interval '24 hours'
    when '7d' then interval '7 days'
    when '30d' then interval '30 days'
    else null
  end;
  if v_interval is null then raise exception 'invalid range'; end if;

  if p_server_id is not null and (
    char_length(p_server_id) < 1 or char_length(p_server_id) > 64
    or p_server_id !~ '^[A-Za-z0-9._-]{1,64}$'
    or p_server_id ~ '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
  ) then raise exception 'invalid server id'; end if;

  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'invalid cursor';
  end if;

  v_limit := least(greatest(coalesce(p_limit,500),1),500);

  return query
  select events.id,events.host_id,hosts.server_id,hosts.display_name,
    events.occurred_at,events.event_type,events.severity,
    events.from_value,events.to_value,events.numeric_value
  from public.host_monitoring_events as events
  join public.hosts as hosts on hosts.id=events.host_id
  where events.occurred_at >= clock_timestamp()-v_interval
    and events.event_type = 'heartbeat_gap_detected'
    and (p_server_id is null or hosts.server_id=p_server_id)
    and (
      p_before_at is null
      or (events.occurred_at,events.id) < (p_before_at,p_before_id)
    )
  order by events.occurred_at desc,events.id desc
  limit v_limit;
end;
$$;

revoke all on function public.get_host_monitoring_gap_events_v1(text,text,timestamptz,bigint,integer)
  from public, anon, authenticated;
grant execute on function public.get_host_monitoring_gap_events_v1(text,text,timestamptz,bigint,integer)
  to service_role;
