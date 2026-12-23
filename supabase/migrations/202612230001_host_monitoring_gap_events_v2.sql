-- Issue #283 (B): gap 取得 RPC に「実 gap のみ」を返す v2 を追加する。
-- 生成側トリガー (capture_host_monitoring_events) は 150秒超の gap だけを
-- heartbeat_gap_detected として記録するが、v1 は閾値以下の誤検出行も
-- そのまま返すため、誤検出の洪水が再発すると読み側の転送が再び膨らむ。
-- v2 は抽出条件に numeric_value > 150 (生成側の現行定義と同一) を加え、
-- 返却する行の形は v1 と同一に保つ。v1 は残し、コード側は本 RPC が
-- 無い DB では v1 → 全件取得へフォールバックする (デプロイ順序に依存しない)。

create or replace function public.get_host_monitoring_gap_events_v2(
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
  select events.id, events.host_id, hosts.server_id, hosts.display_name,
    events.occurred_at, events.event_type, events.severity,
    events.from_value, events.to_value, events.numeric_value
  from public.host_monitoring_events as events
  join public.hosts as hosts on hosts.id = events.host_id
  where events.occurred_at >= clock_timestamp() - v_interval
    and events.event_type = 'heartbeat_gap_detected'
    and events.numeric_value > 150
    and (p_server_id is null or hosts.server_id = p_server_id)
    and (
      p_before_at is null
      or (events.occurred_at, events.id) < (p_before_at, p_before_id)
    )
  order by events.occurred_at desc, events.id desc
  limit v_limit;
end;
$$;

revoke all on function public.get_host_monitoring_gap_events_v2(text,text,timestamptz,bigint,integer)
  from public, anon, authenticated;
grant execute on function public.get_host_monitoring_gap_events_v2(text,text,timestamptz,bigint,integer)
  to service_role;
