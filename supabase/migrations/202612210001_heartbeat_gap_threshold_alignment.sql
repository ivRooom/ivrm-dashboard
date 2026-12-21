-- Issue #281: heartbeat_gap_detected の生成閾値を Heartbeat 送信間隔と整合させる。
--
-- 根本原因:
--   202608130008 で gap イベント生成閾値を 45 秒へ下げた当時、Heartbeat の
--   送信間隔（IVRM_AGENT_INTERVAL）は 15 秒であり 45 秒は約3ビート欠落に
--   相当して整合していた。その後 Issue #230 で送信間隔が 60 秒へ変更され、
--   通知 reconcile 側の閾値（150秒/300秒）は追随したが、本トリガーの 45 秒は
--   取り残された。正常な 60 秒間隔が常時 45 秒を超過するため、Heartbeat の
--   たびに heartbeat_gap_detected が生成されている（4ホスト × 1,440件/日）。
--
-- 修正:
--   閾値を 150 秒へ戻す。150 秒は通知 reconcile の warning 閾値と同一で、
--   送信間隔 60 秒の 2.5 倍にあたる。per-insert 比較の現行設計のまま、
--   正常間隔では発火せず、実断時は復帰後の最初の Heartbeat で1件だけ
--   生成される（実質的に遷移時のみ）。
--
-- 注意（再発防止）:
--   送信間隔（IVRM_AGENT_INTERVAL）を変更するときは、本閾値と通知
--   reconcile 閾値（150秒/300秒）を同時に変更すること。
--
-- Backfill は行わない。閾値 45 秒の期間中は 150 秒超の実断も既に
-- イベント化されているため、欠落分は存在しない。

create or replace function public.capture_host_monitoring_events()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_previous public.agent_heartbeats%rowtype;
  v_gap_seconds bigint;
  v_uptime_drop bigint;
begin
  select heartbeat.* into v_previous
  from public.agent_heartbeats as heartbeat
  where heartbeat.host_id = new.host_id
    and heartbeat.id <> new.id
    and (
      heartbeat.received_at < new.received_at
      or (heartbeat.received_at = new.received_at and heartbeat.id < new.id)
    )
  order by heartbeat.received_at desc, heartbeat.id desc
  limit 1;

  if not found then return new; end if;

  if new.agent_version is distinct from v_previous.agent_version then
    insert into public.host_monitoring_events
      (event_key,host_id,occurred_at,event_type,severity,from_value,to_value,heartbeat_id)
    values
      ('heartbeat:'||new.id||':agent-version',new.host_id,new.received_at,
       'agent_version_changed','info',v_previous.agent_version,new.agent_version,new.id)
    on conflict (event_key) do nothing;
  end if;

  v_gap_seconds := greatest(
    0,
    floor(extract(epoch from (new.received_at-v_previous.received_at)))::bigint
  );
  if v_gap_seconds > 150 then
    insert into public.host_monitoring_events
      (event_key,host_id,occurred_at,event_type,severity,numeric_value,heartbeat_id)
    values
      ('heartbeat:'||new.id||':gap',new.host_id,new.received_at,
       'heartbeat_gap_detected','warning',v_gap_seconds,new.id)
    on conflict (event_key) do nothing;
  end if;

  if new.uptime_seconds + 60 < v_previous.uptime_seconds then
    v_uptime_drop := greatest(
      0,
      floor(v_previous.uptime_seconds-new.uptime_seconds)::bigint
    );
    insert into public.host_monitoring_events
      (event_key,host_id,occurred_at,event_type,severity,from_value,to_value,numeric_value,heartbeat_id)
    values
      ('heartbeat:'||new.id||':reboot',new.host_id,new.received_at,
       'host_reboot_detected','warning',
       floor(v_previous.uptime_seconds)::bigint::text,
       floor(new.uptime_seconds)::bigint::text,
       v_uptime_drop,new.id)
    on conflict (event_key) do nothing;
  end if;

  return new;
end;
$$;

revoke all on function public.capture_host_monitoring_events()
  from public, anon, authenticated, service_role;

comment on function public.capture_host_monitoring_events() is
  'Host Heartbeat差分を監視イベントへ変換し、150秒超のgapから記録する内部Trigger（閾値は送信間隔60秒と整合させること）';
