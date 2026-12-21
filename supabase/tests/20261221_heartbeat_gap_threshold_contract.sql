-- Issue #281 契約テスト（repo の supabase/tests 契約テスト形式）
--
-- 使い方:
--   1. 本番 ivrm_dashboard の schema-only コピー等で作った scratch DB を用意する
--   2. 修正前確認: そのまま実行すると、関数定義の assertion で落ちる
--      （= 閾値 45 秒のまま heartbeat_gap_detected が洪水になる状態の確認）
--   3. 修正後確認: 202612210001_heartbeat_gap_threshold_alignment.sql を
--      適用してから実行すると、全 assertion を通過して
--      'GAP281 ALL PASS' が表示される
--   トランザクションは常に rollback されるため、fixture は残らない。
--   実行は DB owner（または superuser）で行うこと（RLS のため）。
--
-- 駆動方法は実経路そのもの: agent_heartbeats への INSERT が
-- capture_host_monitoring_events トリガーを起動する。
-- 検証する意味論:
--   - 関数定義の gap 閾値が 150 秒であること（送信間隔 60 秒との整合）
--   - 60 秒間隔の Heartbeat 列では gap イベントが生成されないこと
--   - 120 秒の断（閾値未満のジッタ級）でも生成されないこと
--   - 180 秒の断の復帰時に1件だけ生成され、numeric_value が断の長さに
--     なること。その後 60 秒間隔へ戻っても追加生成されないこと
--   - 回帰: agent_version 変更と uptime 低下（再起動）の検出は従来どおり
--     機能すること

begin;

create or replace function pg_temp.gap281_heartbeat(
  p_host_id uuid,
  p_received_at timestamptz,
  p_agent_version text,
  p_uptime_seconds double precision
)
returns void
language plpgsql
as $$
begin
  insert into public.agent_heartbeats (
    host_id, agent_version, received_at, sent_at,
    request_nonce, body_sha256,
    cpu_count, memory_total_bytes, memory_available_bytes,
    disk_total_bytes, disk_available_bytes,
    load_average_1, load_average_5, load_average_15, uptime_seconds
  ) values (
    p_host_id, p_agent_version, p_received_at, p_received_at,
    md5(random()::text || clock_timestamp()::text || p_received_at::text),
    md5(random()::text || clock_timestamp()::text) || md5(random()::text),
    2, 1024, 512, 1024, 512, 0.1, 0.1, 0.1, p_uptime_seconds
  );
end;
$$;

create or replace function pg_temp.gap281_assert(
  p_condition boolean,
  p_name text
)
returns void
language plpgsql
as $$
begin
  if not coalesce(p_condition, false) then
    raise exception 'GAP281 assertion failed: %', p_name;
  end if;
  raise notice 'GAP281 ok: %', p_name;
end;
$$;

do $$
declare
  v_host_id uuid := gen_random_uuid();
  v_base timestamptz := clock_timestamp() - interval '2 hours';
  v_count integer;
  v_numeric bigint;
  v_def text;
begin
  insert into public.hosts (id, server_id, display_name, provider, enabled)
  values (v_host_id, 'gap-281', 'Issue #281 contract', 'other', true);

  -- 関数定義の期待形: gap 閾値は 150 秒（送信間隔 60 秒の 2.5 倍、
  -- 通知 reconcile の warning 閾値と一致）。
  v_def := pg_get_functiondef('public.capture_host_monitoring_events()'::regprocedure);
  perform pg_temp.gap281_assert(
    position('v_gap_seconds > 150' in v_def) > 0,
    'definition_threshold_is_150'
  );

  -- 60 秒間隔の正常列: gap イベントは生成されない。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base, 'gap-281', 100000);
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '60 seconds', 'gap-281', 100060);
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '120 seconds', 'gap-281', 100120);
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '180 seconds', 'gap-281', 100180);

  select count(*) into v_count
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'heartbeat_gap_detected';
  perform pg_temp.gap281_assert(v_count = 0, 'normal_60s_cadence_no_gap_events');

  -- 120 秒の断: 閾値 150 秒未満なので生成されない。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '300 seconds', 'gap-281', 100300);

  select count(*) into v_count
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'heartbeat_gap_detected';
  perform pg_temp.gap281_assert(v_count = 0, 'gap_120s_below_threshold_no_event');

  -- 180 秒の断: 復帰時の Heartbeat で1件だけ生成され、
  -- numeric_value は断の長さ（180）になる。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '480 seconds', 'gap-281', 100480);

  select count(*), max(numeric_value) into v_count, v_numeric
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'heartbeat_gap_detected';
  perform pg_temp.gap281_assert(v_count = 1, 'gap_180s_generates_single_event');
  perform pg_temp.gap281_assert(v_numeric = 180, 'gap_event_numeric_value_is_gap_length');

  -- 復帰後に 60 秒間隔へ戻っても追加生成されない（遷移時のみ）。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '540 seconds', 'gap-281', 100540);
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '600 seconds', 'gap-281', 100600);

  select count(*) into v_count
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'heartbeat_gap_detected';
  perform pg_temp.gap281_assert(v_count = 1, 'no_additional_gap_events_after_recovery');

  -- 回帰: agent_version 変更は従来どおり検出される。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '660 seconds', 'gap-281-next', 100660);

  select count(*) into v_count
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'agent_version_changed';
  perform pg_temp.gap281_assert(v_count = 1, 'agent_version_change_still_detected');

  -- 回帰: uptime の大幅低下（再起動）は従来どおり検出される。
  perform pg_temp.gap281_heartbeat(v_host_id, v_base + interval '720 seconds', 'gap-281-next', 30);

  select count(*) into v_count
  from public.host_monitoring_events
  where host_id = v_host_id and event_type = 'host_reboot_detected';
  perform pg_temp.gap281_assert(v_count = 1, 'host_reboot_still_detected');

  raise notice 'GAP281 ALL PASS';
end;
$$;

rollback;
