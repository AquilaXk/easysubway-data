import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runIncheonAccessibilityCollector } from "./collect-incheon-accessibility.mjs";
import { registerCurrentIncheonAccessibilitySnapshot } from "./register-current-incheon-accessibility-snapshot.mjs";
import { validateLineage } from "./source-snapshot-policy.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sha = (value) => createHash("sha256").update(value).digest("hex");

async function buildTempRepo(t) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-successor-repo-"));
  const extRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-successor-ext-"));
  t.after(() => Promise.all([
    rm(repoRoot, { recursive: true, force: true }),
    rm(extRoot, { recursive: true, force: true }),
  ]));

  const inventory = JSON.parse(await readFile(path.join(ROOT, "tools/datapack/source-inventory.json"), "utf8"));
  const topologyRel = inventory.sources.find(({ id }) => id === "incheon-transit-station-info").topologyAdmissionEvidence.snapshotPath;
  for (const rel of [
    "tools/datapack/source-inventory.json",
    "tools/datapack/release/source-snapshots.json",
    "tools/datapack/source-governance-policy.json",
    "release/product-gates/datapack-freshness-sla.json",
    topologyRel,
  ]) {
    await mkdir(path.dirname(path.join(repoRoot, rel)), { recursive: true });
    await cp(path.join(ROOT, rel), path.join(repoRoot, rel));
  }

  const observationRoot = path.join(extRoot, "observation");
  const capturedAt = "2026-12-01T00:00:00.000Z";
  await runIncheonAccessibilityCollector([
    "--elevator-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15083478.csv"),
    "--escalator-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15010199.csv"),
    "--wheelchair-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15146049.csv"),
    "--topology-snapshot", path.join(repoRoot, topologyRel),
    "--observation-output", observationRoot,
    "--captured-at", capturedAt,
  ]);

  const manifest = JSON.parse(await readFile(path.join(observationRoot, "observation.json"), "utf8"));
  const snapshot = JSON.parse(await readFile(path.join(observationRoot, manifest.snapshotFile), "utf8"));
  const rawBytes = await readFile(path.join(observationRoot, manifest.rawArtifactFile));
  const receiptPath = path.join(extRoot, "receipt.json");
  const receipt = {
    schemaVersion: 1,
    artifactKind: "incheon-accessibility-raw-object-receipt",
    sourceId: "incheon-transit-accessibility",
    snapshotId: snapshot.snapshotId,
    snapshotRawSha256: snapshot.rawSha256,
    capturedAt,
    snapshotFileSha256: manifest.snapshotFileSha256,
    rawObjectUri: `oci://axvym6vk8g7i/easysubway-datapacks/source-raw/incheon-transit-accessibility/20261201/${sha(rawBytes)}.json`,
    rawObjectSha256: sha(rawBytes),
    byteSize: rawBytes.length,
    storedAt: "2026-12-01T00:01:00.000Z",
    rawRetentionExpiresAt: "2027-03-01T00:00:00.000Z",
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { repoRoot, observationRoot, receiptPath, snapshot, receipt };
}

test("후속 인천 접근성 스냅샷 등록기는 원장 계보를 잇고 최초 admissionEvidence를 보존하며 registrationEvidence를 갱신한다", async (t) => {
  const { repoRoot, observationRoot, receiptPath, snapshot } = await buildTempRepo(t);
  const beforeInv = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/source-inventory.json"), "utf8"));
  const beforeAdmission = structuredClone(beforeInv.sources.find(({ id }) => id === "incheon-transit-accessibility").admissionEvidence);

  const result = await registerCurrentIncheonAccessibilitySnapshot({
    repositoryRoot: repoRoot,
    observationRoot,
    receiptPath,
    now: new Date("2026-12-01T00:02:00.000Z"),
  });
  assert.equal(result.status, "REGISTERED");
  assert.equal(result.snapshotId, snapshot.snapshotId);
  assert.deepEqual(result.outputs, [
    `tools/datapack/sources/${snapshot.snapshotId}.json`,
    "tools/datapack/source-inventory.json",
    "tools/datapack/release/source-snapshots.json",
  ]);

  const afterInv = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/source-inventory.json"), "utf8"));
  const afterSource = afterInv.sources.find(({ id }) => id === "incheon-transit-accessibility");
  assert.deepEqual(afterSource.admissionEvidence, beforeAdmission);
  assert.equal(afterSource.registrationEvidence.snapshotId, snapshot.snapshotId);
  assert.equal(afterSource.retrievedAt, "2026-12-01");

  const afterLedger = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/release/source-snapshots.json"), "utf8"));
  const lineage = validateLineage(afterLedger);
  assert.equal(lineage.headsBySource["incheon-transit-accessibility"], snapshot.snapshotId);
  const head = afterLedger.find(({ snapshotId }) => snapshotId === snapshot.snapshotId);
  assert.equal(head.previousSnapshotId, result.previousSnapshotId);
  assert.equal(head.diffSummary.status, "CHANGED");
});

test("후속 인천 접근성 스냅샷 등록기는 저장소 내부 경로·변조된 영수증·만료 스냅샷을 fail closed한다", async (t) => {
  const { repoRoot, observationRoot, receiptPath, receipt } = await buildTempRepo(t);
  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot: path.join(repoRoot, "tools/datapack"),
      receiptPath,
      now: new Date("2026-12-01T00:02:00.000Z"),
    }),
    /must stay outside repository/,
  );

  const badReceiptPath = `${receiptPath}.bad`;
  await writeFile(badReceiptPath, JSON.stringify({ ...receipt, rawObjectSha256: "0".repeat(64) }));
  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot,
      receiptPath: badReceiptPath,
      now: new Date("2026-12-01T00:02:00.000Z"),
    }),
    /OCI receipt binding is invalid/,
  );

  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot,
      receiptPath,
      now: new Date("2027-06-01T00:00:00.000Z"),
    }),
    /stale/,
  );
});
