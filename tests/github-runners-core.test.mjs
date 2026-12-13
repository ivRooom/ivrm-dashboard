import assert from "node:assert/strict";
import test from "node:test";
import { parseRepoRunners, selectHomePcRunners } from "../apps/web/lib/github-runners-core.ts";

function runner(overrides = {}) {
  return {
    id: 11,
    name: "desktop-main-1",
    os: "Linux",
    status: "online",
    busy: true,
    labels: [
      { id: 1, name: "self-hosted", type: "read-only" },
      { id: 2, name: "linux", type: "read-only" },
      { id: 3, name: "X64", type: "read-only" },
      { id: 4, name: "home-pc", type: "custom" },
    ],
    ...overrides,
  };
}

function payload(runners) {
  return { total_count: runners.length, runners };
}

test("parses a bounded runner without provider extras leaking in", () => {
  const runners = parseRepoRunners(payload([runner({ extra_field: "ignored" })]), "ivrm-web");
  assert.equal(runners.length, 1);
  assert.equal(runners[0].repo, "ivrm-web");
  assert.equal(runners[0].name, "desktop-main-1");
  assert.equal(runners[0].status, "online");
  assert.equal(runners[0].busy, true);
  assert.deepEqual(runners[0].labels, ["self-hosted", "linux", "X64", "home-pc"]);
  assert.equal("extra_field" in runners[0], false);
});

test("rejects malformed envelopes and runners", () => {
  for (const bad of [
    null,
    [],
    { runners: [] },
    { total_count: -1, runners: [] },
    payload([runner({ status: "exploded" })]),
    payload([runner({ busy: "yes" })]),
    payload([runner({ id: 0 })]),
    payload([runner({ labels: [{ id: 1 }] })]),
    payload([runner({ labels: "home-pc" })]),
  ]) {
    assert.throws(() => parseRepoRunners(bad, "ivrm-web"));
  }
  assert.throws(() => parseRepoRunners(payload([]), "../evil"));
});

test("selects only home-pc runners sorted by repo and name", () => {
  const fleetRunner = runner({
    id: 21,
    name: "ivrm-ghr-abc",
    labels: [
      { id: 1, name: "self-hosted", type: "read-only" },
      { id: 5, name: "ci-runner", type: "custom" },
    ],
  });
  const web2 = runner({ id: 12, name: "desktop-main-2", busy: false });
  const web1 = runner({ id: 11, name: "desktop-main-1" });
  const contracts = runner({
    id: 31,
    name: "desktop-main-contracts",
    status: "offline",
    busy: false,
  });
  const parsed = [
    ...parseRepoRunners(payload([web2, fleetRunner, web1]), "ivrm-web"),
    ...parseRepoRunners(payload([contracts]), "ivrm-contracts"),
  ];
  const selected = selectHomePcRunners(parsed);
  assert.deepEqual(
    selected.map((item) => `${item.repo}/${item.name}`),
    ["ivrm-contracts/desktop-main-contracts", "ivrm-web/desktop-main-1", "ivrm-web/desktop-main-2"],
  );
  assert.equal(selected[0].status, "offline");
});
