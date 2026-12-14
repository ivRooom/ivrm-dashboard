-- CI / Deploy 可視化 (S3): app-01 上の各サービスの稼働イメージ SHA の最新スナップショットのみを保持する。
-- 送信元は S2 の fleet コレクタと同一 (ID: aws-app-01-ci-fleet、新規 secret は払い出さない)。
-- Console は稼働 SHA と repo の main SHA を比較して着地/未着地を表示し、
-- 受信から5分を超えたら不明と表示する (最後の正常状態を保持しない)。
-- コレクタは hosts の行ではないため server_id への FK は張らず、RPC 内で ID を固定検証する。
create table public.ci_deploy_snapshots (
  server_id text primary key,
  sent_at timestamptz not null,
  received_at timestamptz not null default clock_timestamp(),
  nonce text not null,
  body_sha256 text not null,
  services jsonb not null
    check (jsonb_typeof(services) = 'array' and jsonb_array_length(services) between 1 and 16)
);
alter table public.ci_deploy_snapshots enable row level security;
alter table public.ci_deploy_snapshots force row level security;
revoke all on public.ci_deploy_snapshots from public, anon, authenticated, service_role;
grant select(server_id,sent_at,received_at,services)
  on public.ci_deploy_snapshots to service_role;

create function public.insert_ci_deploy_snapshot_v1(
  p_server_id text,
  p_sent_at timestamptz,
  p_request_nonce text,
  p_body_sha256 text,
  p_services jsonb
)
returns text language plpgsql security definer set search_path=pg_catalog,public as $$
declare previous public.ci_deploy_snapshots%rowtype;
begin
  if p_server_id is distinct from 'aws-app-01-ci-fleet' then return 'unknown_agent'; end if;
  if p_request_nonce is null or p_request_nonce !~ '^[a-f0-9]{32}$'
    or p_body_sha256 is null or p_body_sha256 !~ '^[a-f0-9]{64}$'
    or p_sent_at is null
    or p_sent_at < clock_timestamp()-interval '5 minutes'
    or p_sent_at > clock_timestamp()+interval '30 seconds'
    or p_services is null or jsonb_typeof(p_services) <> 'array'
    or jsonb_array_length(p_services) not between 1 and 16
    or octet_length(p_services::text) > 8192
  then return 'invalid_payload'; end if;

  -- services の要素検証: キーは service / imageSha の2つだけ、service は対象 allowlist のみ、
  -- imageSha は null か 40桁 hex、service の重複なし。
  if exists (
    select 1 from jsonb_array_elements(p_services) as item
    where jsonb_typeof(item) is distinct from 'object'
      or (select count(*) from jsonb_object_keys(item)) <> 2
      or not (item ?& array['service','imageSha'])
      or (item->>'service' in ('api','admin','member','home','mail-web','contact','release','auth')) is distinct from true
      or (item->>'imageSha' is not null and item->>'imageSha' !~ '^[0-9a-f]{40}$')
  ) then return 'invalid_payload'; end if;
  if (select count(distinct item->>'service') from jsonb_array_elements(p_services) as item)
      <> jsonb_array_length(p_services)
  then return 'invalid_payload'; end if;

  select * into previous from public.ci_deploy_snapshots where server_id=p_server_id;
  if found then
    if p_request_nonce=previous.nonce or p_sent_at<=previous.sent_at then return 'replayed_request'; end if;
    if previous.received_at>clock_timestamp()-interval '30 seconds' then return 'rate_limited'; end if;
  end if;

  insert into public.ci_deploy_snapshots(server_id,sent_at,nonce,body_sha256,services)
  values(p_server_id,p_sent_at,p_request_nonce,p_body_sha256,p_services)
  on conflict(server_id) do update set
    sent_at=excluded.sent_at,
    received_at=clock_timestamp(),
    nonce=excluded.nonce,
    body_sha256=excluded.body_sha256,
    services=excluded.services;
  return 'accepted';
end $$;
revoke all on function public.insert_ci_deploy_snapshot_v1(text,timestamptz,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.insert_ci_deploy_snapshot_v1(text,timestamptz,text,text,jsonb) to service_role;
