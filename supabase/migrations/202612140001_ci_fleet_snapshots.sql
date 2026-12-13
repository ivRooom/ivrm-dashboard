-- CI / Deploy 可視化 (S2): AWS fleet (github-aws-runners) の最新スナップショットのみを保持する。
-- app-01 上のコレクタ (ID: aws-app-01-ci-fleet) が HMAC 署名付きで送信し、
-- Console は受信から5分を超えたら unknown と表示する (最後の正常状態を保持しない)。
-- コレクタは hosts の行ではないため server_id への FK は張らず、RPC 内で ID を固定検証する。
create table public.ci_fleet_snapshots (
  server_id text primary key,
  sent_at timestamptz not null,
  received_at timestamptz not null default clock_timestamp(),
  nonce text not null,
  body_sha256 text not null,
  build_queue_messages integer not null check (build_queue_messages between 0 and 100000),
  build_queue_oldest_age_seconds integer
    check (build_queue_oldest_age_seconds is null or build_queue_oldest_age_seconds between 0 and 31536000),
  dlq_messages integer not null check (dlq_messages between 0 and 100000),
  running_instances integer not null check (running_instances between 0 and 1000)
);
alter table public.ci_fleet_snapshots enable row level security;
alter table public.ci_fleet_snapshots force row level security;
revoke all on public.ci_fleet_snapshots from public, anon, authenticated, service_role;
grant select(server_id,sent_at,received_at,build_queue_messages,build_queue_oldest_age_seconds,dlq_messages,running_instances)
  on public.ci_fleet_snapshots to service_role;

create function public.insert_ci_fleet_snapshot_v1(
  p_server_id text,
  p_sent_at timestamptz,
  p_request_nonce text,
  p_body_sha256 text,
  p_build_queue_messages integer,
  p_build_queue_oldest_age_seconds integer,
  p_dlq_messages integer,
  p_running_instances integer
)
returns text language plpgsql security definer set search_path=pg_catalog,public as $$
declare previous public.ci_fleet_snapshots%rowtype;
begin
  if p_server_id is distinct from 'aws-app-01-ci-fleet' then return 'unknown_agent'; end if;
  if p_request_nonce is null or p_request_nonce !~ '^[a-f0-9]{32}$'
    or p_body_sha256 is null or p_body_sha256 !~ '^[a-f0-9]{64}$'
    or p_sent_at is null
    or p_sent_at < clock_timestamp()-interval '5 minutes'
    or p_sent_at > clock_timestamp()+interval '30 seconds'
    or p_build_queue_messages is null or p_build_queue_messages not between 0 and 100000
    or p_dlq_messages is null or p_dlq_messages not between 0 and 100000
    or p_running_instances is null or p_running_instances not between 0 and 1000
    or (p_build_queue_oldest_age_seconds is not null
        and p_build_queue_oldest_age_seconds not between 0 and 31536000)
    or (p_build_queue_messages = 0 and p_build_queue_oldest_age_seconds is not null)
  then return 'invalid_payload'; end if;

  select * into previous from public.ci_fleet_snapshots where server_id=p_server_id;
  if found then
    if p_request_nonce=previous.nonce or p_sent_at<=previous.sent_at then return 'replayed_request'; end if;
    if previous.received_at>clock_timestamp()-interval '30 seconds' then return 'rate_limited'; end if;
  end if;

  insert into public.ci_fleet_snapshots(
    server_id,sent_at,nonce,body_sha256,build_queue_messages,
    build_queue_oldest_age_seconds,dlq_messages,running_instances)
  values(
    p_server_id,p_sent_at,p_request_nonce,p_body_sha256,p_build_queue_messages,
    p_build_queue_oldest_age_seconds,p_dlq_messages,p_running_instances)
  on conflict(server_id) do update set
    sent_at=excluded.sent_at,
    received_at=clock_timestamp(),
    nonce=excluded.nonce,
    body_sha256=excluded.body_sha256,
    build_queue_messages=excluded.build_queue_messages,
    build_queue_oldest_age_seconds=excluded.build_queue_oldest_age_seconds,
    dlq_messages=excluded.dlq_messages,
    running_instances=excluded.running_instances;
  return 'accepted';
end $$;
revoke all on function public.insert_ci_fleet_snapshot_v1(text,timestamptz,text,text,integer,integer,integer,integer) from public,anon,authenticated;
grant execute on function public.insert_ci_fleet_snapshot_v1(text,timestamptz,text,text,integer,integer,integer,integer) to service_role;
