-- #259: HTTP ターゲットの provider 使用量超過 (Netlify の usage_exceeded /
-- Vercel の DEPLOYMENT_DISABLED) を reason_code 'provider_usage_exceeded'
-- として汎用の 'unexpected_state' と区別する。許可リストは
-- cloud_monitor_targets の CHECK 制約と ingest_cloud_monitor_v1 の検証の
-- 2か所にあるため、両方を拡張する。

alter table public.cloud_monitor_targets
  drop constraint cloud_monitor_targets_reason_code_check;

alter table public.cloud_monitor_targets
  add constraint cloud_monitor_targets_reason_code_check
  check (reason_code in ('ok','not_received','not_configured','auth_error','forbidden','timeout','provider_error','not_found','unexpected_state','dns_mismatch','provider_usage_exceeded'));

create or replace function public.ingest_cloud_monitor_v1(
  p_server_id text, p_nonce text, p_body_sha256 text, p_observed_at timestamptz, p_results jsonb
) returns text language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_host public.hosts%rowtype; r jsonb; t public.cloud_monitor_targets%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('ivrm-cloud-monitor',0));
  select * into v_host from public.hosts where server_id=p_server_id and enabled for update;
  if not found then return 'unknown_agent'; end if;
  if p_nonce is null or p_nonce !~ '^[a-f0-9]{32}$' or p_body_sha256 is null
    or p_body_sha256 !~ '^[a-f0-9]{64}$' or p_observed_at is null
    or abs(extract(epoch from clock_timestamp()-p_observed_at))>300
    or p_observed_at > clock_timestamp()+interval '30 seconds'
    or p_results is null or jsonb_typeof(p_results)<>'array' then return 'invalid_payload'; end if;
  if jsonb_array_length(p_results) not between 1 and 50 then return 'invalid_payload'; end if;
  if exists(select 1 from public.cloud_monitor_requests where collector_server_id=p_server_id and nonce=p_nonce)
    then return 'replayed_request'; end if;
  if exists(select 1 from public.cloud_monitor_requests where collector_server_id=p_server_id
    and received_at>clock_timestamp()-interval '15 seconds') then return 'rate_limited'; end if;
  if (select count(distinct value->>'id') from jsonb_array_elements(p_results))<>jsonb_array_length(p_results)
    then return 'invalid_payload'; end if;
  -- Validate the entire batch before accepting its nonce or updating any target.
  for r in select value from jsonb_array_elements(p_results) loop
    if jsonb_typeof(r)<>'object' or not (r ?& array['id','status','reasonCode'])
      or r - array['id','status','reasonCode'] <> '{}'::jsonb
      or coalesce(r->>'status','') not in ('operational','degraded','outage','unknown','error')
      or coalesce(r->>'reasonCode','') not in ('ok','not_configured','auth_error','forbidden','timeout','provider_error','not_found','unexpected_state','dns_mismatch','provider_usage_exceeded')
      or (r->>'status'='operational' and r->>'reasonCode'<>'ok') then return 'invalid_payload'; end if;
    select * into t from public.cloud_monitor_targets where id=r->>'id' and collector_server_id=p_server_id;
    if not found then return 'target_not_allowed'; end if;
  end loop;
  insert into public.cloud_monitor_requests(collector_server_id,nonce,body_sha256) values(p_server_id,p_nonce,p_body_sha256);
  for r in select value from jsonb_array_elements(p_results) loop
    update public.cloud_monitor_targets set status=r->>'status',reason_code=r->>'reasonCode',
      observed_at=p_observed_at,received_at=clock_timestamp()
      where id=r->>'id' and enabled and (observed_at is null or observed_at<p_observed_at);
    if found then
      insert into public.cloud_monitor_samples(target_id,status,reason_code,observed_at)
        values(r->>'id',r->>'status',r->>'reasonCode',p_observed_at);
    end if;
  end loop;
  perform public.reconcile_cloud_monitor_signals_v1();
  return 'accepted';
end; $$;
