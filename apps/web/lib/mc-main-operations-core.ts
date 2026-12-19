// mc-main Safe Lifecycle (Operation Agent) の SUPABASE_URL 検証 (Issue #276)。
// mc-main-operations.ts の configuration() が使う純粋ロジックを切り出したもの。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (既存 core と同じ制約)。

// app-01 の内部 rest-bridge のホスト名。deploy/postgrest/docker-compose.web.yml が
// web コンテナの SUPABASE_URL に固定する内部 URL
// (http://ivrm-dashboard-rest-bridge:3000) のホスト部。
// HTTP はこのホスト名に厳密に一致する場合だけ例外として許可し、
// 任意の HTTP ホストは許可しない。
export const INTERNAL_REST_BRIDGE_HOSTNAME = "ivrm-dashboard-rest-bridge";

// SUPABASE_URL を検証し、正規化した URL 文字列を返す。
// - HTTPS は認証情報・hash が無い場合に許可する (従来どおり)。
// - HTTP は内部 rest-bridge 宛の場合だけ許可し、認証情報・hash の拒否は
//   HTTPS と同じく維持する。
// - それ以外は従来と同じ文言のエラーを投げる
//   (operation-internal-error.ts がこの文言を configuration_error に分類する)。
export function parseSupabaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("SUPABASE_URLがURLではありません");
  }
  const isHttps = parsed.protocol === "https:";
  const isInternalBridgeHttp =
    parsed.protocol === "http:" && parsed.hostname === INTERNAL_REST_BRIDGE_HOSTNAME;
  if (
    (!isHttps && !isInternalBridgeHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error("SUPABASE_URLは認証情報を含まないHTTPS URLで指定してください");
  }
  return parsed.toString().replace(/\/$/, "");
}
