-- Issue #259 contracts: reason_code 'provider_usage_exceeded' is accepted
-- end to end (ingest validation + target CHECK constraint) once the
-- 202612140001 migration is applied, and unknown codes stay rejected.
\set ON_ERROR_STOP on
do $$
declare result text;
begin
  update public.cloud_monitor_targets set enabled=true where id='aws-app';
  update public.cloud_monitor_requests set received_at=received_at-interval '16 seconds';
  result:=public.ingest_cloud_monitor_v1('collector-a',repeat('1',32),repeat('b',64),clock_timestamp(),
    '[{"id":"aws-app","status":"outage","reasonCode":"provider_usage_exceeded"}]');
  if result<>'accepted' then raise exception 'provider usage reason rejected: %',result; end if;
  if (select reason_code from public.cloud_monitor_targets where id='aws-app')<>'provider_usage_exceeded'
    then raise exception 'provider usage reason not stored'; end if;
  if not exists(select 1 from public.notification_signal_state
    where signal_key='cloud:state:aws-app' and active and reason='outage:provider_usage_exceeded')
    then raise exception 'signal reason does not carry the provider stoppage'; end if;
  update public.cloud_monitor_requests set received_at=received_at-interval '16 seconds';
  result:=public.ingest_cloud_monitor_v1('collector-a',repeat('2',32),repeat('b',64),clock_timestamp(),
    '[{"id":"aws-app","status":"outage","reasonCode":"provider_said_so"}]');
  if result<>'invalid_payload' then raise exception 'unknown reason accepted: %',result; end if;
  begin
    update public.cloud_monitor_targets set reason_code='provider_said_so' where id='aws-app';
    raise exception 'target check constraint accepted an unknown reason';
  exception when check_violation then null;
  end;
end; $$;
select 'cloud provider usage reason contracts passed' as result;
