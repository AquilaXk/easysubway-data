import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateLedgerChange } from "../ci/source-ledger-gate.mjs";
import {
  productionAccessibilityFreshUntil,
  validateRegisteredIncheonAccessibilityFixture,
} from "./build-datapack.mjs";
import { runIncheonAccessibilityCollector } from "./collect-incheon-accessibility.mjs";
import { admittedIncheonAccessibilityEvidence } from "./materialize-incheon-accessibility.mjs";
import { publishIncheonAccessibilityRawArtifact } from "./publish-incheon-accessibility-raw.mjs";
import { registerCurrentIncheonAccessibilitySnapshot } from "./register-current-incheon-accessibility-snapshot.mjs";
import { validateLineage } from "./source-snapshot-policy.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sha = (value) => createHash("sha256").update(value).digest("hex");

function nextUtcDayInstant(previousRetrievedAt, timeSuffix = "T00:00:00.000Z") {
  const prevMs = Date.parse(previousRetrievedAt);
  const nextDay = new Date(prevMs + 86_400_000).toISOString().slice(0, 10);
  const candidate = `${nextDay}${timeSuffix}`;
  if (Date.parse(candidate) > prevMs) return candidate;
  const followingDay = new Date(prevMs + 2 * 86_400_000).toISOString().slice(0, 10);
  return `${followingDay}${timeSuffix}`;
}

async function buildTempRepo(t) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-successor-repo-"));
  const extRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-successor-ext-"));
  t.after(() => Promise.all([
    rm(repoRoot, { recursive: true, force: true }),
    rm(extRoot, { recursive: true, force: true }),
  ]));

  const inventory = JSON.parse(await readFile(path.join(ROOT, "tools/datapack/source-inventory.json"), "utf8"));
  const ledger = JSON.parse(await readFile(path.join(ROOT, "tools/datapack/release/source-snapshots.json"), "utf8"));
  const lineage = validateLineage(ledger);
  const previousHead = ledger.find(({ snapshotId }) => snapshotId === lineage.headsBySource["incheon-transit-accessibility"]);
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
  const capturedAt = nextUtcDayInstant(previousHead.retrievedAt, "T00:00:00.000Z");
  const capturedDayCompact = capturedAt.slice(0, 10).replaceAll("-", "");
  const storedAt = new Date(Date.parse(capturedAt) + 60_000).toISOString();
  const registerNow = new Date(Date.parse(capturedAt) + 120_000);
  const rawRetentionExpiresAt = new Date(Date.parse(capturedAt) + 90 * 86_400_000).toISOString();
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
    rawObjectUri: `oci://axvym6vk8g7i/easysubway-datapacks/source-raw/incheon-transit-accessibility/${capturedDayCompact}/${sha(rawBytes)}.json`,
    rawObjectSha256: sha(rawBytes),
    byteSize: rawBytes.length,
    storedAt,
    rawRetentionExpiresAt,
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { repoRoot, observationRoot, receiptPath, snapshot, receipt, previousHead, capturedAt, registerNow };
}

test("후속 인천 접근성 스냅샷 등록기는 원장 계보를 잇고 최초 admissionEvidence를 보존하며 registrationEvidence를 갱신한다", async (t) => {
  const { repoRoot, observationRoot, receiptPath, snapshot, previousHead, capturedAt, registerNow } = await buildTempRepo(t);
  const beforeInv = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/source-inventory.json"), "utf8"));
  const beforeAdmission = structuredClone(beforeInv.sources.find(({ id }) => id === "incheon-transit-accessibility").admissionEvidence);

  const result = await registerCurrentIncheonAccessibilitySnapshot({
    repositoryRoot: repoRoot,
    observationRoot,
    receiptPath,
    now: registerNow,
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
  assert.equal(afterSource.retrievedAt, capturedAt.slice(0, 10));

  const afterLedger = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/release/source-snapshots.json"), "utf8"));
  const lineage = validateLineage(afterLedger);
  assert.equal(lineage.headsBySource["incheon-transit-accessibility"], snapshot.snapshotId);
  const head = afterLedger.find(({ snapshotId }) => snapshotId === snapshot.snapshotId);
  assert.equal(head.previousSnapshotId, result.previousSnapshotId);
  assert.equal(head.diffSummary.status, "CHANGED");
});

test("후속 인천 접근성 스냅샷 등록기는 저장소 내부 경로·변조된 영수증·만료 스냅샷·약관 변경을 fail closed한다", async (t) => {
  const { repoRoot, observationRoot, receiptPath, receipt, registerNow } = await buildTempRepo(t);
  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot: path.join(repoRoot, "tools/datapack"),
      receiptPath,
      now: registerNow,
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
      now: registerNow,
    }),
    /OCI receipt binding is invalid/,
  );

  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot,
      receiptPath,
      now: new Date(registerNow.getTime() + 180 * 86_400_000),
    }),
    /stale/,
  );

  const govPath = path.join(repoRoot, "tools/datapack/source-governance-policy.json");
  const origGovBytes = await readFile(govPath);
  const changedTermsGov = JSON.parse(origGovBytes.toString("utf8"));
  changedTermsGov.sources.find(({ sourceId }) => sourceId === "incheon-transit-accessibility").licenseReview.termsHash = "0".repeat(64);
  await writeFile(govPath, `${JSON.stringify(changedTermsGov, null, 2)}\n`);
  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot,
      receiptPath,
      now: registerNow,
    }),
    /carry-forward failed: LICENSE_CHANGED/,
  );
  const expiredReviewGov = JSON.parse(origGovBytes.toString("utf8"));
  expiredReviewGov.sources.find(({ sourceId }) => sourceId === "incheon-transit-accessibility").licenseReview.nextReviewAt = registerNow.toISOString();
  await writeFile(govPath, `${JSON.stringify(expiredReviewGov, null, 2)}\n`);
  await assert.rejects(
    registerCurrentIncheonAccessibilitySnapshot({
      repositoryRoot: repoRoot,
      observationRoot,
      receiptPath,
      now: registerNow,
    }),
    /carry-forward failed: REVIEW_EXPIRED/,
  );
});

test("수집→OCI 발행→후속 등록→원장 게이트→물질화 admit까지 자정 경계(16:37Z / 01:37 KST) E2E가 통과한다", async (t) => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-e2e-repo-"));
  const extRoot = await mkdtemp(path.join(os.tmpdir(), "incheon-e2e-ext-"));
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

  const baseLedger = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/release/source-snapshots.json"), "utf8"));
  const previousHead = baseLedger.find(({ snapshotId }) => snapshotId === validateLineage(baseLedger).headsBySource["incheon-transit-accessibility"]);
  const observationRoot = path.join(extRoot, "observation");
  const receiptPath = path.join(extRoot, "receipt.json");
  const capturedAt = nextUtcDayInstant(previousHead.retrievedAt, "T16:37:00.000Z");
  const publishNow = new Date(Date.parse(capturedAt) + 30_000);
  const registerNow = new Date(Date.parse(capturedAt) + 60_000);
  const admissionNow = new Date(Date.parse(capturedAt) + 120_000);
  const expectedSnapshotId = `incheon-transit-accessibility-${capturedAt.replaceAll(/[-:.]/gu, "")}`;
  await runIncheonAccessibilityCollector([
    "--elevator-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15083478.csv"),
    "--escalator-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15010199.csv"),
    "--wheelchair-input", path.join(ROOT, "tools/datapack/fixtures/incheon-accessibility-raw/data-go-15146049.csv"),
    "--topology-snapshot", path.join(repoRoot, topologyRel),
    "--observation-output", observationRoot,
    "--captured-at", capturedAt,
  ]);

  const stored = new Map();
  const fakeClient = {
    async putObjectIfAbsent(key, body) {
      stored.set(key, Buffer.from(body));
      return true;
    },
    async readObject(key) {
      const body = stored.get(key);
      return body ? { exists: true, body } : { exists: false };
    },
  };

  await publishIncheonAccessibilityRawArtifact({
    observationRoot,
    receiptPath,
    repositoryRoot: repoRoot,
    env: {
      EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL:
        "https://objectstorage.ap-seoul-1.oraclecloud.com/p/redacted/n/axvym6vk8g7i/b/easysubway-datapacks/o",
    },
    client: fakeClient,
    now: publishNow,
  });

  const reg = await registerCurrentIncheonAccessibilitySnapshot({
    repositoryRoot: repoRoot,
    observationRoot,
    receiptPath,
    now: registerNow,
  });
  assert.equal(reg.status, "REGISTERED");
  assert.equal(reg.snapshotId, expectedSnapshotId);

  const nextLedger = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/release/source-snapshots.json"), "utf8"));
  const gate = evaluateLedgerChange({
    baseLedger,
    headLedger: nextLedger,
    policy: JSON.parse(await readFile(path.join(ROOT, "tools/ci/source-ledger-change-policy.json"), "utf8")),
  });
  assert.deepEqual(gate.violations, [], `source-ledger-gate violations: ${JSON.stringify(gate.violations)}`);

  const nextInventory = JSON.parse(await readFile(path.join(repoRoot, "tools/datapack/source-inventory.json"), "utf8"));
  const snapshotBytes = await readFile(path.join(repoRoot, `tools/datapack/sources/${reg.snapshotId}.json`));
  const admission = admittedIncheonAccessibilityEvidence({
    sourceInventory: nextInventory,
    snapshot: JSON.parse(snapshotBytes.toString("utf8")),
    snapshotBytes,
    topologySnapshot: JSON.parse(await readFile(path.join(repoRoot, topologyRel), "utf8")),
    topologyMode: "exact-current",
    now: admissionNow,
  });
  assert.equal(admission.snapshotId, reg.snapshotId);
  assert.equal(admission.facilityCount, 213);
  assert.notEqual(admission.evidenceHash, admission.source.admissionEvidence.sampleEvidenceHash);

  const renewedLedgerEntry = nextLedger.find(({ snapshotId }) => snapshotId === reg.snapshotId);
  const renewedFixture = {
    facilities: structuredClone(admission.fixtureRows.facilities),
    stationFacilityEvidence: structuredClone(admission.fixtureRows.evidence),
  };
  assert.doesNotThrow(() => validateRegisteredIncheonAccessibilityFixture(
    [renewedFixture],
    { admission, projection: renewedLedgerEntry },
    admissionNow,
  ));
  assert.equal(productionAccessibilityFreshUntil(
    [renewedFixture],
    nextInventory,
    [renewedLedgerEntry],
    admissionNow,
    { admittedAccessibilityEvidence: new Map([[admission.source.id, admission]]) },
  ), renewedLedgerEntry.freshnessExpiresAt);

  const tamperedEvidenceFixture = structuredClone(renewedFixture);
  tamperedEvidenceFixture.stationFacilityEvidence[0].evidenceHash = "0".repeat(64);
  assert.throws(() => validateRegisteredIncheonAccessibilityFixture(
    [tamperedEvidenceFixture],
    { admission, projection: renewedLedgerEntry },
    admissionNow,
  ), /registered Incheon accessibility row does not match admission/);
  assert.throws(() => productionAccessibilityFreshUntil(
    [tamperedEvidenceFixture],
    nextInventory,
    [renewedLedgerEntry],
    admissionNow,
    { admittedAccessibilityEvidence: new Map([[admission.source.id, admission]]) },
  ), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  const divergedAdmission = structuredClone(admission);
  divergedAdmission.source.registrationEvidence.contentSha256 = "f".repeat(64);
  assert.throws(() => validateRegisteredIncheonAccessibilityFixture(
    [renewedFixture],
    { admission: divergedAdmission, projection: renewedLedgerEntry },
    admissionNow,
  ), /registered Incheon accessibility projection is invalid or stale/);
});
