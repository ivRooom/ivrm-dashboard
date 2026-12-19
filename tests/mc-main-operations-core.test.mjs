import assert from "node:assert/strict";
import test from "node:test";
import {
  INTERNAL_REST_BRIDGE_HOSTNAME,
  parseSupabaseUrl,
} from "../apps/web/lib/mc-main-operations-core.ts";

const HTTPS_MESSAGE = "SUPABASE_URLは認証情報を含まないHTTPS URLで指定してください";

test("accepts a plain HTTPS URL and strips one trailing slash", () => {
  assert.equal(parseSupabaseUrl("https://db.example.internal"), "https://db.example.internal");
  assert.equal(parseSupabaseUrl("https://db.example.internal/"), "https://db.example.internal");
});

test("accepts the internal rest-bridge HTTP URL used on app-01", () => {
  assert.equal(INTERNAL_REST_BRIDGE_HOSTNAME, "ivrm-dashboard-rest-bridge");
  assert.equal(
    parseSupabaseUrl(`http://${INTERNAL_REST_BRIDGE_HOSTNAME}:3000`),
    "http://ivrm-dashboard-rest-bridge:3000",
  );
});

test("rejects HTTP URLs for any other host", () => {
  for (const raw of [
    "http://example.com",
    "http://localhost:3000",
    `http://${INTERNAL_REST_BRIDGE_HOSTNAME}.example.com:3000`,
    `http://evil-${INTERNAL_REST_BRIDGE_HOSTNAME}:3000`,
    `http://${INTERNAL_REST_BRIDGE_HOSTNAME}.:3000`,
  ]) {
    assert.throws(() => parseSupabaseUrl(raw), { message: HTTPS_MESSAGE });
  }
});

test("rejects URLs with credentials or a hash, including the bridge host", () => {
  for (const raw of [
    "https://user:password@example.com",
    "https://user@example.com",
    "https://example.com/#fragment",
    `http://user:password@${INTERNAL_REST_BRIDGE_HOSTNAME}:3000`,
    `http://${INTERNAL_REST_BRIDGE_HOSTNAME}:3000/#fragment`,
  ]) {
    assert.throws(() => parseSupabaseUrl(raw), { message: HTTPS_MESSAGE });
  }
});

test("rejects a bridge-looking userinfo trick", () => {
  // ホスト名は @ の後ろ側 (example.com) として解釈されるため一致しない。
  assert.throws(
    () => parseSupabaseUrl(`http://${INTERNAL_REST_BRIDGE_HOSTNAME}@example.com:3000`),
    { message: HTTPS_MESSAGE },
  );
});

test("rejects non-HTTP(S) schemes", () => {
  assert.throws(() => parseSupabaseUrl("ftp://example.com"), { message: HTTPS_MESSAGE });
});

test("rejects non-URL input with the parse error message", () => {
  assert.throws(() => parseSupabaseUrl("not a url"), {
    message: "SUPABASE_URLがURLではありません",
  });
});
