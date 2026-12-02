import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  decideCurrentIncheonAccessibilityRefresh,
  runCurrentIncheonAccessibilityRefreshDecision,
} from "./decide-current-incheon-accessibility-refresh.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const INVENTORY_PATH = path.join(root, "tools/datapack/source-inventory.json");
const LEDGER_PATH = path.join(root, "tools/datapack/release/source-snapshots.json");
const POLICY_PATH = path.join(root, "release/product-gates/datapack-freshness-sla.json");

test("인천 접근성 refresh 판정은 만료 전 NOT_DUE, 경보 창 DUE, 만료 후 EXPIRED를 반환한다", async () => {
  const notDue = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    now: new Date("2026-10-01T00:00:00.000Z"),
  });
  assert.equal(notDue.state, "NOT_DUE");
  assert.equal(notDue.sourceId, "incheon-transit-accessibility");

  const due = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    now: new Date(Date.parse(notDue.freshUntil) - 60_000),
  });
  assert.equal(due.state, "DUE");

  const expired = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    now: new Date(Date.parse(notDue.freshUntil) + 1_000),
  });
  assert.equal(expired.state, "EXPIRED");
});

test("인천 접근성 refresh 판정 CLI는 decision JSON과 GITHUB_OUTPUT을 기록하고 원장 불일치를 거부한다", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "incheon-refresh-decision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputPath = path.join(dir, "decision.json");
  const githubOutputPath = path.join(dir, "github-output.txt");
  const ledger = JSON.parse(await readFile(LEDGER_PATH, "utf8"));
  const incheonInv = JSON.parse(await readFile(INVENTORY_PATH, "utf8")).sources
    .find(({ id }) => id === "incheon-transit-accessibility");
  const head = ledger.find(({ snapshotId }) => snapshotId === incheonInv.registrationEvidence.snapshotId);
  const headExpiresMs = Date.parse(head.freshnessExpiresAt);

  const notDue = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    now: new Date(headExpiresMs - 10 * 86_400_000),
  });
  assert.equal(notDue.state, "NOT_DUE");

  const due = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    now: new Date(headExpiresMs - 60_000),
  });
  assert.equal(due.state, "DUE");

  const expiredNow = new Date(headExpiresMs + 60_000);
  const result = await runCurrentIncheonAccessibilityRefreshDecision({
    inventoryPath: INVENTORY_PATH,
    ledgerPath: LEDGER_PATH,
    policyPath: POLICY_PATH,
    outputPath,
    githubOutputPath,
    now: expiredNow,
  });
  assert.equal(result.state, "EXPIRED");
  const written = JSON.parse(await readFile(outputPath, "utf8"));
  assert.deepEqual(written, result);
  const ghOut = await readFile(githubOutputPath, "utf8");
  assert.match(ghOut, /^state=EXPIRED$/mu);

  const badInventory = JSON.parse(await readFile(INVENTORY_PATH, "utf8"));
  badInventory.sources.find(({ id }) => id === "incheon-transit-accessibility").registrationEvidence.snapshotId = "incheon-transit-accessibility-20990101T000000000Z";
  const badInventoryPath = path.join(dir, "bad-inventory.json");
  await writeFile(badInventoryPath, JSON.stringify(badInventory));
  await assert.rejects(
    decideCurrentIncheonAccessibilityRefresh({
      inventoryPath: badInventoryPath,
      ledgerPath: LEDGER_PATH,
      policyPath: POLICY_PATH,
      now: expiredNow,
    }),
    /ledger head does not match inventory registration/,
  );
});
