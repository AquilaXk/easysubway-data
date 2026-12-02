import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256 } from "../lib/hash.mjs";
import {
  admittedKricEscalatorAccessibilityEvidence,
  productionAccessibilityFreshUntil,
} from "./build-datapack.mjs";

test("accessibility freshness ignores ordinary walk edges", (t) => {
  const previousBuildNow = process.env.EASYSUBWAY_DATAPACK_BUILD_NOW;
  process.env.EASYSUBWAY_DATAPACK_BUILD_NOW = "2026-07-28T00:00:00.000Z";
  t.after(() => {
    if (previousBuildNow === undefined) delete process.env.EASYSUBWAY_DATAPACK_BUILD_NOW;
    else process.env.EASYSUBWAY_DATAPACK_BUILD_NOW = previousBuildNow;
  });

  const freshUntil = productionAccessibilityFreshUntil([{
    facilities: [],
    stationFacilityEvidence: [],
    networkEdges: [
      { edgeType: "WALK", sourceId: "topology", sourceSnapshotId: "topology-snapshot" },
      { edgeType: "ENTRY", sourceId: "accessibility", sourceSnapshotId: "accessibility-snapshot" },
    ],
  }], {
    sources: [{ id: "accessibility", accessibilityAdmissionEvidence: {
      snapshotId: "accessibility-snapshot", freshUntil: "2026-07-28T00:00:00.000Z",
    } }],
  }, [{
    sourceId: "accessibility", snapshotId: "accessibility-snapshot",
    freshnessExpiresAt: "2026-08-28T00:00:00.000Z",
  }]);

  assert.equal(freshUntil, "2026-08-28T00:00:00.000Z");
});

test("accessibility freshness fails closed at the locked snapshot policy boundary", (t) => {
  const previousBuildNow = process.env.EASYSUBWAY_DATAPACK_BUILD_NOW;
  process.env.EASYSUBWAY_DATAPACK_BUILD_NOW = "2026-07-28T00:00:00.000Z";
  t.after(() => {
    if (previousBuildNow === undefined) delete process.env.EASYSUBWAY_DATAPACK_BUILD_NOW;
    else process.env.EASYSUBWAY_DATAPACK_BUILD_NOW = previousBuildNow;
  });

  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId: "accessibility", sourceSnapshotId: "accessibility-snapshot" }],
  }], {
    sources: [{ id: "accessibility", accessibilityAdmissionEvidence: {
      snapshotId: "accessibility-snapshot", freshUntil: "2026-07-29T00:00:00.000Z",
    } }],
  }, [{
    sourceId: "accessibility", snapshotId: "accessibility-snapshot",
    freshnessExpiresAt: "2026-07-28T00:00:00.000Z",
  }]), /production accessibility snapshot is stale: accessibility/);
});

test("accessibility freshness reports missing admission without a TypeError", () => {
  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId: "missing", sourceSnapshotId: undefined }],
  }], { sources: [] }, []), /production accessibility evidence mismatch: missing/);
});

test("registered Incheon accessibility freshness uses the generic candidate projection", () => {
  const sourceId = "incheon-transit-accessibility";
  const snapshotId = "incheon-transit-accessibility-20260828T043356000Z";
  const evidenceHash = "a".repeat(64);
  const schemaFingerprint = "b".repeat(64);
  const claimBindingsSha256 = "c".repeat(64);
  const adminReviewRecordHash = "d".repeat(64);
  const rawSha256 = "e".repeat(64);
  const source = {
    id: sourceId,
    requiredForProductionPack: true,
    productionUseAllowed: true,
    license: { redistributionAllowed: true },
    admissionEvidence: { sampleEvidenceHash: evidenceHash, adminReviewRecordHash },
    registrationEvidence: {
      sourceId,
      snapshotId,
      rawObjectUri: "oci://example/incheon.json",
      rawObjectSha256: rawSha256,
      contentSha256: evidenceHash,
      normalizedSchemaFingerprint: schemaFingerprint,
      claimBindingsSha256,
      adminReviewRecordHash,
    },
  };
  const admission = { source, snapshotId, evidenceHash };
  assert.equal(productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash }],
  }], { sources: [source] }, [{
    sourceId,
    snapshotId,
    rawObjectUri: "oci://example/incheon.json",
    rawSha256,
    schemaFingerprint,
    adminReviewRecordHash,
    licenseStatus: "PASS",
    redistributionAllowed: true,
    credentialRedacted: true,
    snapshotStatus: "LOCKED",
    freshnessExpiresAt: "2026-08-28T00:00:00.000Z",
  }], new Date("2026-07-28T00:00:00.000Z"), {
    admittedAccessibilityEvidence: new Map([[sourceId, admission]]),
  }), "2026-08-28T00:00:00.000Z");
});

test("registered Incheon accessibility freshness accepts renewed snapshot hashes and fails closed on mismatch", () => {
  const sourceId = "incheon-transit-accessibility";
  const snapshotId = "incheon-transit-accessibility-20261201T000000000Z";
  const initialSampleEvidenceHash = "9".repeat(64);
  const renewedEvidenceHash = "1".repeat(64);
  const schemaFingerprint = "b".repeat(64);
  const claimBindingsSha256 = "c".repeat(64);
  const adminReviewRecordHash = "d".repeat(64);
  const rawSha256 = "e".repeat(64);
  const now = new Date("2026-12-01T01:00:00.000Z");
  const projection = {
    sourceId,
    snapshotId,
    rawObjectUri: "oci://example/incheon-renewed.json",
    rawSha256,
    schemaFingerprint,
    adminReviewRecordHash,
    licenseStatus: "PASS",
    redistributionAllowed: true,
    credentialRedacted: true,
    snapshotStatus: "LOCKED",
    freshnessExpiresAt: "2027-03-01T00:00:00.000Z",
  };
  const makeSource = (contentSha256) => ({
    id: sourceId,
    requiredForProductionPack: true,
    productionUseAllowed: true,
    license: { redistributionAllowed: true },
    admissionEvidence: { sampleEvidenceHash: initialSampleEvidenceHash, adminReviewRecordHash },
    registrationEvidence: {
      sourceId,
      snapshotId,
      rawObjectUri: "oci://example/incheon-renewed.json",
      rawObjectSha256: rawSha256,
      contentSha256,
      normalizedSchemaFingerprint: schemaFingerprint,
      claimBindingsSha256,
      adminReviewRecordHash,
    },
  });

  const renewedSource = makeSource(renewedEvidenceHash);
  const renewedAdmission = { source: renewedSource, snapshotId, evidenceHash: renewedEvidenceHash };
  assert.equal(productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: renewedEvidenceHash }],
    stationFacilityEvidence: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: renewedEvidenceHash }],
  }], { sources: [renewedSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, renewedAdmission]]),
  }), "2027-03-01T00:00:00.000Z");

  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: initialSampleEvidenceHash }],
  }], { sources: [renewedSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, renewedAdmission]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: "2".repeat(64) }],
  }], { sources: [renewedSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, renewedAdmission]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  const mismatchedRegistrationSource = makeSource("3".repeat(64));
  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: renewedEvidenceHash }],
  }], { sources: [mismatchedRegistrationSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, {
      source: mismatchedRegistrationSource,
      snapshotId,
      evidenceHash: renewedEvidenceHash,
    }]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: renewedEvidenceHash }],
  }], { sources: [renewedSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, {
      source: renewedSource,
      snapshotId,
      evidenceHash: "4".repeat(64),
    }]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: renewedEvidenceHash }],
    stationFacilityEvidence: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: "5".repeat(64) }],
  }], { sources: [renewedSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, renewedAdmission]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);

  const missingHashSource = makeSource(undefined);
  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: undefined }],
  }], { sources: [missingHashSource] }, [projection], now, {
    admittedAccessibilityEvidence: new Map([[sourceId, {
      source: missingHashSource,
      snapshotId,
      evidenceHash: undefined,
    }]]),
  }), /production accessibility snapshot mismatch: incheon-transit-accessibility/);
});

test("registered KRIC escalator accessibility freshness validates per-query evidenceHashes Set", () => {
  const sourceId = "kric-station-escalator-detailed";
  const snapshotId = "kric-station-escalator-detailed-20261105T201741340Z";
  const facilityEvidenceHash = "a".repeat(64);
  const statusEvidenceHash = "b".repeat(64);
  const source = {
    id: sourceId,
    requiredForProductionPack: false,
    productionUseAllowed: true,
    license: { redistributionAllowed: true },
    accessibilityAdmissionEvidence: {
      snapshotId,
      freshUntil: "2026-11-06T20:17:41.340Z",
    },
  };
  const admission = {
    source,
    snapshotId,
    freshUntil: "2026-11-06T20:17:41.340Z",
    evidenceHashes: new Set([facilityEvidenceHash, statusEvidenceHash]),
  };
  assert.equal(productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: facilityEvidenceHash }],
    stationFacilityEvidence: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: statusEvidenceHash }],
  }], { sources: [source] }, [], new Date("2026-11-05T20:30:00.000Z"), {
    admittedAccessibilityEvidence: new Map([[sourceId, admission]]),
  }), "2026-11-06T20:17:41.340Z");
  assert.throws(() => productionAccessibilityFreshUntil([{
    facilities: [{ sourceId, sourceSnapshotId: snapshotId, evidenceHash: "c".repeat(64) }],
  }], { sources: [source] }, [], new Date("2026-11-05T20:30:00.000Z"), {
    admittedAccessibilityEvidence: new Map([[sourceId, admission]]),
  }), /production accessibility snapshot mismatch: kric-station-escalator-detailed/);
});

test("admittedKricEscalatorAccessibilityEvidence skips snapshot lookup when packs omit KRIC escalator rows", async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "kric-escalator-skip-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const sourceId = "kric-station-escalator-detailed";
  const snapshotId = "kric-station-escalator-detailed-20261105T201741340Z";
  const inventory = {
    sources: [{
      id: sourceId,
      requiredForProductionPack: false,
      productionUseAllowed: true,
      capabilities: { facility: { productionUseAllowed: true } },
      license: { redistributionAllowed: true },
      admissionEvidence: { licenseEvidenceHash: "2".repeat(64) },
      accessibilityAdmissionEvidence: {
        decision: "APPROVED",
        productionUseAllowed: true,
        licenseEvidenceHash: "2".repeat(64),
        snapshotId,
        snapshotPath: `tools/datapack/sources/${snapshotId}.json`,
        capturedAt: "2026-11-05T20:17:41.340Z",
        observedAt: "2026-11-05T20:17:41.340Z",
        freshUntil: "2026-11-06T20:17:41.340Z",
        absenceEvidenceMode: "EXHAUSTIVE_LIST",
        rawSha256: "3".repeat(64),
        contentSha256: "4".repeat(64),
        schemaFingerprint: "bf492f17cab7aa5ff8bb4ca4426162d6833bb6de639d1c3613d4ec2e47f892ab",
        snapshotFileSha256: "5".repeat(64),
      },
    }],
  };
  const packsWithoutEscalator = [{
    facilities: [{ sourceId: "kric-station-convenience-standard" }],
    stationFacilityEvidence: [{ sourceId: "kric-station-convenience-standard" }],
    networkEdges: [{ edgeType: "ENTRY", sourceId: "seoul-metro-accessibility" }],
  }];

  const skippedAdmission = await admittedKricEscalatorAccessibilityEvidence(
    inventory,
    packsWithoutEscalator,
    tempRoot,
  );
  assert.equal(skippedAdmission, null);
});

test("admittedKricEscalatorAccessibilityEvidence validates snapshot identity and rejects tampering", async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "kric-escalator-admit-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const sourceId = "kric-station-escalator-detailed";
  const capturedAt = "2026-11-05T20:17:41.340Z";
  const freshUntil = "2026-11-06T20:17:41.340Z";
  const snapshotId = "kric-station-escalator-detailed-20261105T201741340Z";
  const stationId = "station-9707f89c740a";
  const lineId = "shinbundang";
  const row = {
    dtlLoc: "(B2) 오금환승",
    exitNo: null,
    grndDvNmFr: "지하",
    grndDvNmTo: "지하",
    lnCd: "D1",
    railOprIsttCd: "DX",
    runStinFlorFr: 2,
    runStinFlorTo: 1,
    stinCd: "D004",
    updnDvNm: "상행",
  };
  const rows = [row];
  const rawResponseSha256 = "1".repeat(64);
  const providerRecordHash = sha256(JSON.stringify(rows));
  const query = {
    stationId,
    lineId,
    railOprIsttCd: "DX",
    lnCd: "D1",
    stinCd: "D004",
    canonicalMappings: [{ artifactId: "bundled-capital", stationId, lineId }],
    status: "PRESENT",
    rawResponseSha256,
    providerRecordHash,
    rows,
  };
  const queries = [query];
  const { rawResponseSha256: _ignoredRaw, ...contentQuery } = query;
  const contentSha256 = sha256(JSON.stringify([contentQuery]));
  const rawSha256 = sha256(JSON.stringify([{
    stationId,
    lineId,
    railOprIsttCd: "DX",
    lnCd: "D1",
    stinCd: "D004",
    rawResponseSha256,
  }]));
  const schemaFingerprint = sha256(JSON.stringify([
    "dtlLoc", "exitNo", "grndDvNmFr", "grndDvNmTo", "lnCd",
    "railOprIsttCd", "runStinFlorFr", "runStinFlorTo", "stinCd", "updnDvNm",
  ]));
  const redactedRequestFingerprint = sha256(JSON.stringify({
    endpoint: "https://openapi.kric.go.kr/openapi/convenientInfo/stationEscalator",
    tuples: [{ railOprIsttCd: "DX", lnCd: "D1", stinCd: "D004" }],
  }));
  const snapshot = {
    schemaVersion: 1,
    artifactKind: "kric-accessibility-snapshot",
    sourceId,
    snapshotId,
    capturedAt,
    observedAt: capturedAt,
    freshUntil,
    credentialRedacted: true,
    providerResultCode: "00",
    schemaStatus: "PASS",
    absenceEvidenceMode: "EXHAUSTIVE_LIST",
    queryCount: 1,
    rowCount: 1,
    rawSha256,
    contentSha256,
    schemaFingerprint,
    redactedRequestFingerprint,
    queries,
  };
  const snapshotRelPath = `tools/datapack/sources/${snapshotId}.json`;
  const snapshotAbsPath = path.join(tempRoot, snapshotRelPath);
  await mkdir(path.dirname(snapshotAbsPath), { recursive: true });
  const snapshotBytes = `${JSON.stringify(snapshot, null, 2)}\n`;
  await writeFile(snapshotAbsPath, snapshotBytes, "utf8");
  const snapshotFileSha256 = sha256(snapshotBytes);
  const licenseEvidenceHash = "2".repeat(64);

  const validSource = {
    id: sourceId,
    requiredForProductionPack: false,
    productionUseAllowed: true,
    capabilities: { facility: { productionUseAllowed: true } },
    license: { redistributionAllowed: true },
    admissionEvidence: { licenseEvidenceHash },
    accessibilityAdmissionEvidence: {
      decision: "APPROVED",
      productionUseAllowed: true,
      licenseEvidenceHash,
      snapshotId,
      snapshotPath: snapshotRelPath,
      capturedAt,
      observedAt: capturedAt,
      freshUntil,
      absenceEvidenceMode: "EXHAUSTIVE_LIST",
      rawSha256,
      contentSha256,
      schemaFingerprint,
      snapshotFileSha256,
    },
  };
  const expectedRowEvidenceHash = sha256(JSON.stringify({
    snapshotId,
    query: { railOprIsttCd: "DX", lnCd: "D1", stinCd: "D004" },
    providerRecordHash: sha256(JSON.stringify(row)),
  }));
  const packs = [{
    stations: [{ id: stationId, nameKo: "신사" }],
    stationLines: [{ stationId, lineId }],
    facilities: [{
      sourceId,
      sourceSnapshotId: snapshotId,
      evidenceHash: expectedRowEvidenceHash,
    }],
  }];

  const admitted = await admittedKricEscalatorAccessibilityEvidence(
    { sources: [validSource] },
    packs,
    tempRoot,
  );
  assert.equal(admitted?.snapshotId, snapshotId);
  assert.equal(admitted?.freshUntil, "2026-11-06T20:17:41.340Z");
  assert.equal(admitted?.evidenceHashes.has(expectedRowEvidenceHash), true);
  assert.equal(productionAccessibilityFreshUntil(
    packs,
    { sources: [validSource] },
    [],
    new Date("2026-11-05T20:30:00.000Z"),
    { admittedAccessibilityEvidence: new Map([[sourceId, admitted]]) },
  ), "2026-11-06T20:17:41.340Z");

  const mismatchedLicenseInventory = {
    sources: [{
      ...validSource,
      accessibilityAdmissionEvidence: {
        ...validSource.accessibilityAdmissionEvidence,
        licenseEvidenceHash: "9".repeat(64),
      },
    }],
  };
  await assert.rejects(
    admittedKricEscalatorAccessibilityEvidence(mismatchedLicenseInventory, packs, tempRoot),
    /production accessibility snapshot mismatch: kric-station-escalator-detailed/,
  );

  const tamperedSnapshot = {
    ...snapshot,
    queries: [{ ...query, providerRecordHash: "f".repeat(64) }],
  };
  const tamperedBytes = `${JSON.stringify(tamperedSnapshot, null, 2)}\n`;
  await writeFile(snapshotAbsPath, tamperedBytes, "utf8");
  const tamperedInventory = {
    sources: [{
      ...validSource,
      accessibilityAdmissionEvidence: {
        ...validSource.accessibilityAdmissionEvidence,
        snapshotFileSha256: sha256(tamperedBytes),
      },
    }],
  };
  await assert.rejects(
    admittedKricEscalatorAccessibilityEvidence(tamperedInventory, packs, tempRoot),
    /production accessibility snapshot mismatch: kric-station-escalator-detailed/,
  );
});

test("admittedKricEscalatorAccessibilityEvidence verifies LOCKED ledger P90D freshness when ledgerFreshness is enabled", async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "kric-escalator-ledger-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  const sourceId = "kric-station-escalator-detailed";
  const capturedAt = "2026-11-25T14:25:09.372Z";
  const freshUntil = "2026-11-26T14:25:09.372Z";
  const ledgerFreshnessExpiresAt = "2027-02-23T14:25:09.372Z";
  const snapshotId = "kric-station-escalator-detailed-20261125T142509372Z";
  const stationId = "station-9707f89c740a";
  const lineId = "shinbundang";
  const row = {
    dtlLoc: "(B2) 오금환승",
    exitNo: null,
    grndDvNmFr: "지하",
    grndDvNmTo: "지하",
    lnCd: "D1",
    railOprIsttCd: "DX",
    runStinFlorFr: 2,
    runStinFlorTo: 1,
    stinCd: "D004",
    updnDvNm: "상행",
  };
  const rows = [row];
  const rawResponseSha256 = "1".repeat(64);
  const providerRecordHash = sha256(JSON.stringify(rows));
  const query = {
    stationId,
    lineId,
    railOprIsttCd: "DX",
    lnCd: "D1",
    stinCd: "D004",
    canonicalMappings: [{ artifactId: "bundled-capital", stationId, lineId }],
    status: "PRESENT",
    rawResponseSha256,
    providerRecordHash,
    rows,
  };
  const { rawResponseSha256: _ignoredRaw, ...contentQuery } = query;
  const contentSha256 = sha256(JSON.stringify([contentQuery]));
  const rawSha256 = sha256(JSON.stringify([{
    stationId,
    lineId,
    railOprIsttCd: "DX",
    lnCd: "D1",
    stinCd: "D004",
    rawResponseSha256,
  }]));
  const schemaFingerprint = sha256(JSON.stringify([
    "dtlLoc", "exitNo", "grndDvNmFr", "grndDvNmTo", "lnCd",
    "railOprIsttCd", "runStinFlorFr", "runStinFlorTo", "stinCd", "updnDvNm",
  ]));
  const redactedRequestFingerprint = sha256(JSON.stringify({
    endpoint: "https://openapi.kric.go.kr/openapi/convenientInfo/stationEscalator",
    tuples: [{ railOprIsttCd: "DX", lnCd: "D1", stinCd: "D004" }],
  }));
  const snapshot = {
    schemaVersion: 1,
    artifactKind: "kric-accessibility-snapshot",
    sourceId,
    snapshotId,
    capturedAt,
    observedAt: capturedAt,
    freshUntil,
    credentialRedacted: true,
    providerResultCode: "00",
    schemaStatus: "PASS",
    absenceEvidenceMode: "EXHAUSTIVE_LIST",
    queryCount: 1,
    rowCount: 1,
    rawSha256,
    contentSha256,
    schemaFingerprint,
    redactedRequestFingerprint,
    queries: [query],
  };
  const snapshotRelPath = `tools/datapack/sources/${snapshotId}.json`;
  const snapshotAbsPath = path.join(tempRoot, snapshotRelPath);
  await mkdir(path.dirname(snapshotAbsPath), { recursive: true });
  const snapshotBytes = `${JSON.stringify(snapshot, null, 2)}\n`;
  await writeFile(snapshotAbsPath, snapshotBytes, "utf8");
  const snapshotFileSha256 = sha256(snapshotBytes);
  const licenseEvidenceHash = "2".repeat(64);
  const adminReviewRecordHash = "a".repeat(64);

  const validSource = {
    id: sourceId,
    requiredForProductionPack: false,
    productionUseAllowed: true,
    capabilities: { facility: { productionUseAllowed: true } },
    license: { redistributionAllowed: true },
    admissionEvidence: { licenseEvidenceHash, adminReviewRecordHash },
    accessibilityAdmissionEvidence: {
      decision: "APPROVED",
      productionUseAllowed: true,
      licenseEvidenceHash,
      snapshotId,
      snapshotPath: snapshotRelPath,
      capturedAt,
      observedAt: capturedAt,
      freshUntil,
      absenceEvidenceMode: "EXHAUSTIVE_LIST",
      rawSha256,
      contentSha256,
      schemaFingerprint,
      snapshotFileSha256,
    },
  };
  const expectedRowEvidenceHash = sha256(JSON.stringify({
    snapshotId,
    query: { railOprIsttCd: "DX", lnCd: "D1", stinCd: "D004" },
    providerRecordHash: sha256(JSON.stringify(row)),
  }));
  const packs = [{
    stations: [{ id: stationId, nameKo: "신사" }],
    stationLines: [{ stationId, lineId }],
    facilities: [{
      sourceId,
      sourceSnapshotId: snapshotId,
      evidenceHash: expectedRowEvidenceHash,
    }],
  }];

  const policyPath = path.join(tempRoot, "release/product-gates/datapack-freshness-sla.json");
  await mkdir(path.dirname(policyPath), { recursive: true });
  await writeFile(policyPath, `${JSON.stringify({
    schemaVersion: 1,
    clockSkewSeconds: 300,
    sourceClasses: [{
      id: "static_accessibility_facility",
      sourceIds: [sourceId],
      basisField: "retrievedAt",
      reverificationCadence: "P90D",
    }],
  }, null, 2)}\n`, "utf8");

  const ledgerPath = path.join(tempRoot, "tools/datapack/release/source-snapshots.json");
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  const baseLedgerRow = {
    sourceId,
    snapshotId,
    snapshotStatus: "LOCKED",
    licenseStatus: "PASS",
    redistributionAllowed: true,
    credentialRedacted: true,
    retrievedAt: capturedAt,
    contentSha256,
    schemaFingerprint,
    adminReviewRecordHash,
    freshnessExpiresAt: ledgerFreshnessExpiresAt,
    rawReceipt: {
      snapshotRawSha256: rawSha256,
      snapshotFileSha256,
    },
  };
  await writeFile(ledgerPath, `${JSON.stringify([baseLedgerRow], null, 2)}\n`, "utf8");

  const admitted = await admittedKricEscalatorAccessibilityEvidence(
    { sources: [validSource] },
    packs,
    tempRoot,
    { ledgerFreshness: true },
  );
  assert.equal(admitted?.freshUntil, freshUntil);
  assert.equal(admitted?.ledgerFreshnessExpiresAt, ledgerFreshnessExpiresAt);

  // 수집 후 24시간 초과(2026-12-02) · SLA 90일 미만에서는 원장 만료 시각으로 통과한다.
  assert.equal(productionAccessibilityFreshUntil(
    packs,
    { sources: [validSource] },
    [],
    new Date("2026-12-02T04:33:34.349Z"),
    { admittedAccessibilityEvidence: new Map([[sourceId, admitted]]) },
  ), ledgerFreshnessExpiresAt);

  // 90일 경계 이상에서는 stale로 거부한다.
  assert.throws(() => productionAccessibilityFreshUntil(
    packs,
    { sources: [validSource] },
    [],
    new Date(ledgerFreshnessExpiresAt),
    { admittedAccessibilityEvidence: new Map([[sourceId, admitted]]) },
  ), /production accessibility snapshot is stale: kric-station-escalator-detailed/);

  // 1) 원장 freshnessExpiresAt가 SLA(P90D) 파생값과 다르면 거부한다.
  await writeFile(ledgerPath, `${JSON.stringify([{
    ...baseLedgerRow,
    freshnessExpiresAt: "2027-02-24T14:25:09.372Z",
  }], null, 2)}\n`, "utf8");
  await assert.rejects(
    admittedKricEscalatorAccessibilityEvidence({ sources: [validSource] }, packs, tempRoot, { ledgerFreshness: true }),
    /production accessibility snapshot mismatch: kric-station-escalator-detailed/,
  );

  // 2) 원장 snapshotStatus가 LOCKED가 아니면 거부한다.
  await writeFile(ledgerPath, `${JSON.stringify([{
    ...baseLedgerRow,
    snapshotStatus: "SUPERSEDED",
  }], null, 2)}\n`, "utf8");
  await assert.rejects(
    admittedKricEscalatorAccessibilityEvidence({ sources: [validSource] }, packs, tempRoot, { ledgerFreshness: true }),
    /production accessibility snapshot mismatch: kric-station-escalator-detailed/,
  );

  // 3) 원장 rawReceipt.snapshotFileSha256 불일치 시 거부한다.
  await writeFile(ledgerPath, `${JSON.stringify([{
    ...baseLedgerRow,
    rawReceipt: { ...baseLedgerRow.rawReceipt, snapshotFileSha256: "f".repeat(64) },
  }], null, 2)}\n`, "utf8");
  await assert.rejects(
    admittedKricEscalatorAccessibilityEvidence({ sources: [validSource] }, packs, tempRoot, { ledgerFreshness: true }),
    /production accessibility snapshot mismatch: kric-station-escalator-detailed/,
  );

  // 4) productionAccessibilityFreshUntil에 24시간 freshUntil보다 이른 ledgerFreshnessExpiresAt나 잘못된 날짜를 넘기면 거부한다.
  assert.throws(() => productionAccessibilityFreshUntil(
    packs,
    { sources: [validSource] },
    [],
    new Date("2026-11-25T15:00:00.000Z"),
    { admittedAccessibilityEvidence: new Map([[sourceId, { ...admitted, ledgerFreshnessExpiresAt: "2026-11-26T00:00:00.000Z" }]]) },
  ), /production accessibility snapshot mismatch: kric-station-escalator-detailed/);
  assert.throws(() => productionAccessibilityFreshUntil(
    packs,
    { sources: [validSource] },
    [],
    new Date("2026-11-25T15:00:00.000Z"),
    { admittedAccessibilityEvidence: new Map([[sourceId, { ...admitted, ledgerFreshnessExpiresAt: "not-a-date" }]]) },
  ), /production accessibility snapshot mismatch: kric-station-escalator-detailed/);
});

