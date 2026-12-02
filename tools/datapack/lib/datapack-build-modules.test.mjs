import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import * as buildDatapack from "../build-datapack.mjs";
import {
  assertExactKeys,
  boolFlag,
  canonicalFareAdditionalSteps,
  canonicalLabelPolygon,
  isAsymmetricTransferLink,
  officialOdFareQuoteValues,
  optionalLatitude,
  optionalLongitude,
  outOfStationTransferNetworkEdges,
  parseArgs,
  requiredNonNegativeInteger,
  requiredPositiveInteger,
  requiredString,
  requiredUtcDateString,
  serviceDate,
  sha256HexString,
  timestamp,
  transferValidatedItxStationCatalogEvidence,
  validatedItxStationCatalogEvidence,
} from "./datapack-value-validators.mjs";
import { validateFixture } from "./datapack-fixture-validation.mjs";
import {
  canonicalProductionPackUrl,
  fixtureSignaturePayload,
  outputPathForPack,
  packSignature,
  regionalQualityMetrics,
} from "./datapack-manifest-metrics.mjs";
import { derivationKind, packFieldProvenance } from "./datapack-field-provenance.mjs";
import {
  candidateArtifactFreshness,
  timetableFreshnessSkipReason,
} from "./datapack-freshness-evaluator.mjs";
import { normalizeUnverifiedNetworkEdgeStates } from "./datapack-topology-projection.mjs";
import { buildSqlitePack } from "./datapack-sqlite-writer.mjs";

const root = path.resolve(import.meta.dirname, "../../..");

test("datapack-value-validators: 경계값과 잘못된 입력을 Fail-Closed로 거부한다", () => {
  assert.equal(requiredString("  seoul  ", "x"), "seoul");
  assert.throws(() => requiredString("   ", "x"), /non-empty string/);

  assert.equal(sha256HexString("A".repeat(64), "h"), "a".repeat(64));
  assert.throws(() => sha256HexString("z".repeat(64), "h"), /sha256 hex string/);

  assert.equal(requiredUtcDateString("2026-12-02T00:00:00Z", "t"), "2026-12-02T00:00:00Z");
  assert.throws(() => requiredUtcDateString("2026-12-02T00:00:00", "t"), /timezone offset/);

  assert.equal(requiredPositiveInteger(1, "p"), 1);
  assert.throws(() => requiredPositiveInteger(0, "p"), /positive integer/);
  assert.equal(requiredNonNegativeInteger(0, "n"), 0);
  assert.throws(() => requiredNonNegativeInteger(-1, "n"), /non-negative integer/);

  assert.equal(optionalLatitude(37.5665359, "lat"), 37.566536);
  assert.equal(optionalLatitude(null, "lat"), null);
  assert.throws(() => optionalLatitude(90.0001, "lat"), /between -90 and 90/);
  assert.equal(optionalLongitude(126.9779692, "lon"), 126.977969);
  assert.throws(() => optionalLongitude(-180.0001, "lon"), /between -180 and 180/);

  assert.equal(serviceDate("20261202", "d"), "20261202");
  assert.throws(() => serviceDate("2026-12-02", "d"), /YYYYMMDD/);
  assert.equal(boolFlag(undefined, "b"), 0);
  assert.equal(boolFlag(true, "b"), 1);
  assert.throws(() => boolFlag("true", "b"), /boolean/);
  assert.equal(timestamp(""), null);
  assert.equal(timestamp("2026-12-02T00:00:00Z"), 1796169600);
  assert.throws(() => timestamp("not-a-date"), /invalid timestamp/);

  assert.throws(() => parseArgs(["--fixture"]), /invalid argument/);
  assert.deepEqual(parseArgs(["--fixture", "a.json", "--output", "out"]), {
    fixture: "a.json",
    output: "out",
  });

  assert.throws(() => assertExactKeys({ a: 1, b: 2 }, ["a"], "k"), /k\.b is not allowed/);
  assert.throws(() => assertExactKeys({ a: 1 }, ["a", "b"], "k"), /k\.b is required/);

  assert.equal(
    canonicalFareAdditionalSteps([{ distanceMeters: 5000, cardFare: 100, cashFare: 100 }], "steps"),
    '[{"distanceMeters":5000,"cardFare":100,"cashFare":100}]',
  );
  assert.equal(canonicalLabelPolygon("", "poly"), "");
  assert.throws(
    () => canonicalLabelPolygon([{ x: 0, y: 0 }, { x: 1, y: 1 }], "poly"),
    /at least three points/,
  );
});

test("datapack-value-validators: 비대칭 역외 환승의 양방향 플래그를 거부하고 정상 양방향은 역방향 간선을 만든다", () => {
  assert.equal(isAsymmetricTransferLink({ slopeLevel: 2 }), true);
  assert.equal(isAsymmetricTransferLink({ slopeLevel: 1, elevationDifferenceMeters: 3 }), true);
  assert.equal(isAsymmetricTransferLink({ slopeLevel: 1, elevationDifferenceMeters: 0 }), false);

  assert.throws(
    () => outOfStationTransferNetworkEdges({
      outOfStationTransferLinks: [{
        id: "ost-asym",
        fromStationId: "s1",
        fromLineId: "l1",
        toStationId: "s2",
        toLineId: "l2",
        slopeLevel: 2,
        bidirectional: true,
      }],
    }),
    /asymmetric out-of-station transfer link must not be bidirectional/,
  );

  const edges = outOfStationTransferNetworkEdges({
    outOfStationTransferLinks: [{
      id: "ost-flat",
      fromStationId: "s1",
      fromLineId: "l1",
      toStationId: "s2",
      toLineId: "l2",
      slopeLevel: 1,
      durationSeconds: 120,
      distanceMeters: 90,
      bidirectional: true,
    }],
  });
  assert.equal(edges.length, 2);
  assert.equal(edges[0].id, "ost-flat");
  assert.equal(edges[1].id, "ost-flat-reverse");
  assert.equal(edges[1].fromNodeId, "s2:l2");
  assert.equal(edges[1].toNodeId, "s1:l1");
});

test("datapack-value-validators: officialOdFareQuoteValues와 ITX WeakMap 이전을 검증한다", () => {
  const hash = "b".repeat(64);
  const admission = {
    decision: "APPROVED",
    sourceId: "fare-src",
    snapshotId: "snap-1",
    fareStationLineMappingLedgerHash: hash,
  };
  const validRow = {
    originStationId: "st-a",
    destinationStationId: "st-b",
    sourceId: "fare-src",
    snapshotId: "snap-1",
    mappingLedgerHash: hash,
    gnrlCardFare: 1400,
    gnrlCashFare: 1500,
    yungCardFare: 800,
    yungCashFare: 900,
    childCardFare: 500,
    childCashFare: 500,
  };
  assert.equal(officialOdFareQuoteValues(validRow, admission)[5], 1400);
  assert.throws(
    () => officialOdFareQuoteValues({ ...validRow, destinationStationId: "st-a" }, admission),
    /endpoints must be distinct/,
  );
  assert.throws(
    () => officialOdFareQuoteValues(validRow, { ...admission, decision: "REJECTED" }),
    /approved admission/,
  );

  const srcPack = { id: "capital", version: "1" };
  const dstPack = { id: "capital", version: "1" };
  const store = new WeakMap();
  store.set(srcPack, { marker: "ok" });
  transferValidatedItxStationCatalogEvidence({ packs: [srcPack] }, { packs: [dstPack] }, store);
  assert.deepEqual(store.get(dstPack), { marker: "ok" });
  assert.equal(validatedItxStationCatalogEvidence instanceof WeakMap, true);
});

test("datapack-fixture-validation: production 비HTTPS URL과 미등록 activePack을 거부한다", () => {
  const basePack = {
    id: "capital",
    version: "1",
    artifactKind: "fixture",
    schemaVersion: "1",
    url: "catalog/capital-v1.sqlite.gz",
    sourceInventory: [{
      id: "src-1",
      owner: "owner",
      url: "https://example.go.kr/data",
      license: "KOGL-1",
      licenseStatus: "redistributable",
      redistributionAllowed: true,
      updateFrequency: "daily",
      updatedAt: "2026-12-01T00:00:00Z",
      fields: ["station_name"],
    }],
    representativeRouteRegressions: [],
    requiredTables: ["stations"],
  };
  assert.doesNotThrow(() => validateFixture({
    manifest: { manifestVersion: 2, ttlSeconds: 3600, activePack: { id: "capital", version: "1" } },
    packs: [basePack],
  }));
  assert.throws(
    () => validateFixture({
      manifest: { manifestVersion: 2, ttlSeconds: 3600, activePack: { id: "busan", version: "1" } },
      packs: [basePack],
    }),
    /manifest\.activePack must match one of fixture packs/,
  );
  assert.throws(
    () => validateFixture({
      manifest: { manifestVersion: 2, ttlSeconds: 3600 },
      packs: [{ ...basePack, artifactKind: "production", url: "http://example.go.kr/catalog/capital-v1.sqlite.gz" }],
    }),
    /pack\.url must be a safe relative path or absolute HTTPS URL/,
  );
  assert.throws(
    () => validateFixture({
      manifest: { manifestVersion: 2, ttlSeconds: 3600 },
      packs: [{ ...basePack, artifactKind: "production", url: "catalog/capital-v1.sqlite.gz" }],
    }),
    /production pack url must be an absolute HTTPS URL/,
  );
});

test("datapack-manifest-metrics·field-provenance·freshness·topology·sqlite-writer 모듈 경계 동작을 검증한다", async () => {
  assert.equal(canonicalProductionPackUrl("https://cdn.example.com/a/b"), "https://cdn.example.com/a/b");
  assert.equal(
    outputPathForPack("/tmp/out", "https://cdn.example.com/catalog/capital-v1.sqlite.gz", { id: "capital", version: "1" }),
    path.join("/tmp/out", "catalog/capital-v1.sqlite.gz"),
  );
  const sig = packSignature({
    id: "capital",
    version: "1",
    artifactKind: "fixture",
    manifestVersion: 2,
    sha256: "a".repeat(64),
    sqliteSha256: "b".repeat(64),
    sizeBytes: 100,
  });
  assert.equal(sig.algorithm, "sha256-pack-manifest-v2");
  assert.equal(
    fixtureSignaturePayload({ id: "p", version: "1", sha256: "a", sqliteSha256: "b", sizeBytes: 10 }),
    "p:1:a:b:10",
  );

  const emptyMetrics = regionalQualityMetrics({ stations: [], stationLines: [], facilities: [], networkEdges: [] });
  assert.equal(emptyMetrics.stationCount, 0);
  assert.equal(emptyMetrics.facilityCoverageRatio, 0);
  assert.equal(emptyMetrics.unknownAccessibilityRatio, 0);

  assert.equal(derivationKind({ provenanceKind: "OFFICIAL_SOURCE" }, "production"), "OFFICIAL");
  assert.equal(derivationKind({}, "fixture"), "FIXTURE");

  const prov = packFieldProvenance({
    id: "capital",
    version: "1",
    sourceInventory: [{ id: "src-a", updatedAt: "2026-12-01T00:00:00Z", fields: ["station_name"] }],
    stations: [{ id: "st-2", sourceId: "src-a" }, { id: "st-1", sourceId: "src-a" }],
    lines: [],
    stationLines: [],
  }, { artifactKind: "fixture", sqliteSha256: "c".repeat(64) });
  assert.deepEqual(prov.records.map((r) => r.entityId), ["st-1", "st-2"]);

  assert.equal(
    timetableFreshnessSkipReason({ productionScopeId: "capital_only", productionPacks: [{}], validationOnly: false }),
    "NOT_NATIONWIDE_SCOPE",
  );
  const freshness = candidateArtifactFreshness({
    networkFreshUntil: "2026-12-20T00:00:00.000Z",
    timetable: {
      freshUntil: "2026-12-15T00:00:00.000Z",
      sources: [{ sourceId: "tt-1", sourceSnapshotId: "snap-1", freshnessExpiresAt: "2026-12-15T00:00:00.000Z" }],
    },
    citedSources: [{ snapshotId: "cited-1", sourceClassId: "c1", status: "FRESH", freshnessExpiresAt: "2026-12-25T00:00:00.000Z" }],
  });
  assert.equal(freshness.freshUntil, "2026-12-15T00:00:00.000Z");
  assert.equal(freshness.decidedBy[0].kind, "timetable");

  const unverifiedPack = {
    networkEdges: [{ id: "e1", verificationStatus: "NOT_VERIFIED", accessibilityStatus: "ACCESSIBLE", stairAccessState: "STEP_FREE" }],
  };
  normalizeUnverifiedNetworkEdgeStates(unverifiedPack);
  assert.equal(unverifiedPack.networkEdges[0].accessibilityStatus, "UNKNOWN");
  assert.equal(unverifiedPack.networkEdges[0].stairAccessState, "UNKNOWN");

  // buildSqlitePack FK 실패 시 결정론적 row_sha256을 포함한 오류를 낸다.
  const schema = await readFile(path.join(root, "tools/datapack/schema/catalog-schema.sql"), "utf8");
  const dir = await mkdtemp(path.join(tmpdir(), "dp-writer-fk-"));
  try {
    const dbPath = path.join(dir, "bad.sqlite");
    assert.throws(
      () => buildSqlitePack(
        dbPath,
        schema,
        {
          id: "capital",
          version: "1",
          schemaVersion: "1",
          artifactKind: "fixture",
          operators: [],
          lines: [{ id: "l1", operatorId: "missing-op", nameKo: "1호선" }],
          stations: [],
          stationLines: [],
        },
        new Map(),
        { repositoryRoot: root },
      ),
      /SQLite foreign-key insert failed: lines row_sha256=[a-f0-9]{64}/,
    );

    const okPath = path.join(dir, "ok.sqlite");
    buildSqlitePack(
      okPath,
      schema,
      {
        id: "capital",
        version: "1",
        schemaVersion: "1",
        artifactKind: "fixture",
        operators: [{ id: "op1", nameKo: "서울교통공사" }],
        lines: [{ id: "l1", operatorId: "op1", nameKo: "1호선" }],
        stations: [{ id: "st1", nameKo: "서울역", normalizedName: "서울역" }],
        stationLines: [{ stationId: "st1", lineId: "l1", lineSequence: 1 }],
      },
      new Map(),
      { repositoryRoot: root },
    );
    const db = new DatabaseSync(okPath);
    try {
      const count = db.prepare("SELECT COUNT(*) AS c FROM stations").get();
      assert.equal(count.c, 1);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // build-datapack.mjs 재수출 함수 참조 동일성 검증
  assert.equal(buildDatapack.buildSqlitePack, buildSqlitePack);
  assert.equal(buildDatapack.packFieldProvenance, packFieldProvenance);
  assert.equal(buildDatapack.isAsymmetricTransferLink, isAsymmetricTransferLink);
  assert.equal(buildDatapack.outOfStationTransferNetworkEdges, outOfStationTransferNetworkEdges);
  assert.equal(buildDatapack.candidateArtifactFreshness, candidateArtifactFreshness);
  assert.equal(buildDatapack.normalizeUnverifiedNetworkEdgeStates, normalizeUnverifiedNetworkEdgeStates);
});
