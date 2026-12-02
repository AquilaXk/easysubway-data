#!/usr/bin/env node
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { requiredCredentialFreeObjectUri, requiredObjectKey } from "./source-snapshot-policy.mjs";
import { NATIONWIDE_CANDIDATE_INPUT_PATHS, validateNationwideCandidateSourceSet } from "./validate-candidate-source-set.mjs";
import { assertNationwideAssemblyInputs } from "./lib/nationwide-assembly-binding.mjs";
import { NATIVE_ADMISSION_KINDS } from "./build-current-five-region-source-fan-in.mjs";
import {
  canonicalJson,
  validatePackUrl,
  validatePackUrlMatchesStagedPath,
} from "./lib/manifest-validation.mjs";
import { topologySnapshotFreshnessMillis } from "./lib/topology-freshness-cutover.mjs";
import {
  officialOdFareAdmissionsBySource,
  officialOdFareQuoteSetHash,
} from "./lib/official-od-fare-evidence.mjs";
import { codepointCompare } from "../lib/codepoint-compare.mjs";
import {
  CAPITAL_MAP_LINE_IDS,
  projectCapitalTopologyOwnership,
  requireCurrentSourceSeparatedCapitalTopology,
} from "./collect-capital-route-topology.mjs";
import {
  validateSourceCandidateSchema,
  validateSourceFreshness,
} from "./collect-korail-itx-cheongchun-timetable.mjs";
import { validateItxServiceDates } from "./collect-tago-itx-cheongchun-od.mjs";
import { hasCurrentItxPromotionIdentity, isCurrentItxPromotionMode, verifyCurrentItxPromotion } from "./lib/itx-promotion-authority.mjs";
import { loadCapitalRouteTopologySnapshot } from "./apply-capital-route-topology-to-bundled-pack.mjs";
import { assertNoRetiredTransitReferences } from "./project-retired-transit-lines.mjs";
import {
  canonicalCurrentReleaseCandidateAccessibilityAuthorityJson,
  canonicalCurrentReleaseCandidateFixtureJson,
  rebuildCurrentReleaseCandidateFixture,
  validateCurrentReleaseCandidateAccessibilityAuthorityReplay,
} from "./build-current-release-candidate-accessibility-input.mjs";
import { materializeStationLineAccessibility } from "./materialize-station-line-accessibility.mjs";
import { materializeAccessibilitySourceInput } from "./materialize-accessibility-source-input.mjs";
import { buildFixture as buildOfficialSourceFixture } from "./import-official-sources.mjs";
import {
  retainPreAuthorityRideEdges,
  syncCanonicalAccessibilityEvidence,
} from "./apply-accessibility-evidence-to-bundled-pack.mjs";
import {
  admittedIncheonAccessibilityEvidence,
  validateProductionIncheonAccessibilityFixture,
} from "./materialize-incheon-accessibility.mjs";
import {
  admittedIncheonTimetableEvidence,
  validateProductionIncheonTimetableFixture,
} from "./materialize-incheon-timetable.mjs";
import { bindStationContacts, loadStationContactInputs } from "./build-station-contacts.mjs";
import {
  deriveTransferGuideSteps,
  loadTransferGuideInputs,
  transferGuideReport,
  transferGuideSourceRow,
} from "./build-transfer-guide-steps.mjs";
import { expandExternalStopTimes } from "./lib/external-stop-times.mjs";
import { deriveFreshnessExpiresAt } from "./freshness-policy.mjs";
import { validateSourceSnapshotFreshness } from "./validate-source-snapshot-freshness.mjs";
import { validateKricAccessibilitySnapshotIdentity } from "./collect-kric-accessibility-snapshots.mjs";
import { KRIC_ESCALATOR_SOURCE_ID, kricQueryFacilities, kricStationContexts } from "./lib/kric-standard-facilities.mjs";
import { sha256 } from "../lib/hash.mjs";
import {
  assertExactKeys,
  buildExpiresAt,
  buildPublishedAt,
  candidateBuildNow,
  compareStrings,
  defaultReleaseSequence,
  isAsymmetricTransferLink,
  officialOdFareQuoteValues,
  optionalPositiveInteger,
  optionalUtcDateString,
  outOfStationTransferNetworkEdges,
  parseArgs,
  requireArg,
  requiredInteger,
  requiredNonNegativeSafeInteger,
  requiredPositiveInteger,
  requiredPositiveSafeInteger,
  requiredString,
  requiredStringArray,
  requiredUtcDateString,
  serviceDate,
  sha256HexString,
  transferValidatedItxStationCatalogEvidence,
  validatedItxStationCatalogEvidence,
} from "./lib/datapack-value-validators.mjs";
import { validateFixture } from "./lib/datapack-fixture-validation.mjs";
import {
  canonicalRepresentativeRouteRegressions,
  canonicalRouteRegressionScope,
  manifestSignature,
  outputPathForPack,
  packSignature,
  regionalQualityMetrics,
  representativeRouteRegressionSignature,
} from "./lib/datapack-manifest-metrics.mjs";
import { derivationKind, packFieldProvenance } from "./lib/datapack-field-provenance.mjs";
import {
  candidateArtifactFreshness,
  incheonAccessibilitySourceId,
  productionAccessibilityFreshUntil,
  productionTimetableFreshness,
  timetableFreshnessSkipReason,
} from "./lib/datapack-freshness-evaluator.mjs";
import {
  admittedCapitalLineEvidence,
  admittedIncheonTopologyEvidence,
  applyCapitalNetworkEdgeEvidence,
  hasNetworkEdgeFixtureProvenance,
  incheonTopologyLineIds,
  materializeCapitalTopologySource,
  materializeIncheonNetworkEdges,
  normalizeUnverifiedNetworkEdgeStates,
  projectCapitalTopologyIntoCanonicalFixture,
  projectIncheonNetworkEdges,
  validateProductionIncheonNetworkEdgeFixture,
  validateSourceSeparatedCurrentTopology,
} from "./lib/datapack-topology-projection.mjs";
import { buildSqlitePack } from "./lib/datapack-sqlite-writer.mjs";

export {
  admittedCapitalLineEvidence,
  admittedIncheonTopologyEvidence,
  buildSqlitePack,
  candidateArtifactFreshness,
  isAsymmetricTransferLink,
  materializeIncheonNetworkEdges,
  normalizeUnverifiedNetworkEdgeStates,
  outOfStationTransferNetworkEdges,
  packFieldProvenance,
  productionAccessibilityFreshUntil,
  productionTimetableFreshness,
  projectCapitalTopologyIntoCanonicalFixture,
  projectIncheonNetworkEdges,
  timetableFreshnessSkipReason,
  transferValidatedItxStationCatalogEvidence,
  validateProductionIncheonNetworkEdgeFixture,
  validateSourceSeparatedCurrentTopology,
};

const root = path.resolve(import.meta.dirname, "../..");
const canonicalSqliteHeaderVersion = 3_053_000;
const stationCatalogPackIdentityKeys = Object.freeze([
  "artifactKind",
  "manifestVersion",
  "catalogPackId",
  "stationSetSha256",
  "payloadSha256",
  "manifestSha256",
]);
const candidateBuildSpecArtifactKind = "datapack-candidate-build-spec";
const candidateBuildSpecHashFields = [
  "sourceSnapshotSetHash",
  "approvedAliasLedgerHash",
  "facilityEvidenceLedgerHash",
  "routeEvidenceLedgerHash",
  "approvedOverrideSetHash",
  "sourceInventorySha256",
];
const sourceSnapshotStatuses = new Set(["LOCKED"]);

export async function main(
  argv = process.argv.slice(2),
  { repositoryRoot = root } = {},
) {
  const root = path.resolve(repositoryRoot);
  const args = parseArgs(argv);
  const buildSpecValidationOnlyRequested = args["build-spec"] != null
    && process.env.EASYSUBWAY_DATAPACK_BUILD_SPEC_VALIDATION_ONLY === "true";
  const outputDir = path.resolve(root, requireArg(args, "output"));
  const schema = await readFile(path.join(root, "tools/datapack/schema/catalog-schema.sql"), "utf8");
  const officialOdFareAdmissionBytes = await readFile(path.join(root, "tools/datapack/official-od-fare-admission.json"));
  const officialOdFareAdmissionBundle = JSON.parse(officialOdFareAdmissionBytes);
  const officialOdFareAdmissions = officialOdFareAdmissionsBySource(officialOdFareAdmissionBundle);
  const {
    fixture,
    candidateBuild,
    artifactFreshUntil,
    outputArtifactKind,
    validationOnlyProductionFixture,
  } = await loadBuildInput(
    args,
    officialOdFareAdmissions,
    officialOdFareAdmissionBytes,
    root,
  );
  if (buildSpecValidationOnlyRequested && validationOnlyProductionFixture !== true) {
    throw new Error(
      "build-spec validation-only requires a production source fixture without accessibility authority replay",
    );
  }
  if (fixture.coverageLineOperatorScopeSemantics === "UNION_OF_PACK_SCOPES" && Array.isArray(fixture.packs)) {
    const packScopes = fixture.packs.flatMap((pack) => pack.coverageLineOperatorScopes ?? []);
    if (packScopes.length > 0) {
      const seen = new Set();
      fixture.coverageLineOperatorScopes = packScopes.filter((scope) => {
        const key = `${scope.regionId}:${scope.operatorId}:${scope.lineId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  }
  validateFixture(fixture);
  const manifestPacks = [];
  const provenancePacks = [];
  const stagedPackFiles = [];
  for (const pack of fixture.packs) {
    const artifactKind = outputArtifactKind ?? pack.artifactKind ?? "fixture";
    if (artifactKind === "production" && pack.stationContacts == null) {
      const contactsInputs = await loadStationContactInputs({ repositoryRoot: root });
      pack.stationContacts = bindStationContacts({ ...contactsInputs, pack }).rows;
    }
    // #957: 국토교통부 환승 이동경로 단계 문장을 원문 그대로 싣는다. 매핑하지 못한 시퀀스는 빼고 provenance 보고에 개수와 목록으로 남긴다.
    if (artifactKind === "production" && pack.transferGuideSteps == null) {
      const guideInputs = await loadTransferGuideInputs({ repositoryRoot: root, evaluationAt: candidateBuildNow().toISOString() });
      const guide = deriveTransferGuideSteps({
        ...guideInputs,
        catalog: { stations: pack.stations, lines: pack.lines, stationLines: pack.stationLines },
        routeEdges: pack.networkEdges ?? [],
      });
      pack.transferGuideSteps = guide.rows;
      pack.transferGuideSources = guide.rows.length === 0
        ? []
        : [transferGuideSourceRow({ result: guide, rawSha256: guideInputs.snapshot.rawSha256 })];
      pack.transferGuideReport = transferGuideReport({ result: guide, rawSha256: guideInputs.snapshot.rawSha256 });
    }
    const packUrl = pack.url ?? `catalog/${pack.id}-v${pack.version}.sqlite.gz`;
    // requiredString은 non-empty 문자열을 강제하고, 검증·경로 파생·매니페스트는 모두 raw packUrl을
    // 대상으로 한다(추출 전 로컬 validatePackUrl과 동일 — 검증 대상과 실사용 문자열 일치).
    requiredString(packUrl, "pack.url");
    validatePackUrl(packUrl, "pack.url");
    validatePackUrlMatchesStagedPath(packUrl, pack, "pack.url");
    const outputPackPath = outputPathForPack(outputDir, packUrl, pack);
    const outputSqlitePath = outputPackPath.replace(/\.gz$/, "");
    const stagingDir = await mkdtemp(path.join(tmpdir(), "easysubway-datapack-pack-"));
    const stagedSqlitePath = path.join(stagingDir, "pack.sqlite");
    let sqliteBytes;
    try {
      buildSqlitePack(stagedSqlitePath, schema, pack, officialOdFareAdmissions, { repositoryRoot: root });
      sqliteBytes = await readFile(stagedSqlitePath);
      // ponytail: offset 96 is informational and otherwise records the platform SQLite patch version.
      sqliteBytes.writeUInt32BE(canonicalSqliteHeaderVersion, 96);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
    // #998: Z_RLE는 SQLite 페이지에서 LZ77 일치를 쓰지 못해 같은 팩이 약 6배 커졌다. 기본 전략 level 9를 쓴다.
    // 결정성은 mtime 0과 고정 Node 런타임(.nvmrc)이, byte 9(OS 표지) 255가 플랫폼 차이 제거를 맡는다.
    const compressedBytes = gzipSync(sqliteBytes, { level: 9, mtime: 0 });
    compressedBytes[9] = 255;
    const compressedSha256 = sha256(compressedBytes);
    const sqliteSha256 = sha256(sqliteBytes);
    const sizeBytes = compressedBytes.length;
    stagedPackFiles.push({ outputPackPath, outputSqlitePath, sqliteBytes, compressedBytes });
    const representativeRouteRegressions = canonicalRepresentativeRouteRegressions(
      pack.representativeRouteRegressions,
    );

    const manifestPack = {
      id: pack.id,
      version: pack.version,
      artifactKind,
      url: packUrl,
      sha256: compressedSha256,
      sqliteSha256,
      sizeBytes,
      signature: packSignature({
        id: pack.id,
        version: pack.version,
        manifestVersion: fixture.manifest.manifestVersion ?? 1,
        artifactKind,
        url: packUrl,
        sha256: compressedSha256,
        sqliteSha256,
        sizeBytes,
      }),
      schemaVersion: pack.schemaVersion,
      sourceInventory: pack.sourceInventory,
      regionalQualityMetrics: regionalQualityMetrics(pack),
      ...(pack.routeRegressionScope ? { routeRegressionScope: canonicalRouteRegressionScope(pack.routeRegressionScope) } : {}),
      representativeRouteRegressions,
      representativeRouteRegressionSignature: representativeRouteRegressionSignature({
        id: pack.id,
        version: pack.version,
        artifactKind,
        url: packUrl,
        sha256: compressedSha256,
        sqliteSha256,
        sizeBytes,
        representativeRouteRegressions,
      }),
      requiredTables: pack.requiredTables,
      minimumTableRows: pack.minimumTableRows ?? {},
    };
    manifestPacks.push(manifestPack);
    provenancePacks.push(packFieldProvenance(pack, {
      artifactKind,
      sqliteSha256,
    }));
  }

  await mkdir(outputDir, { recursive: true });
  for (const staged of stagedPackFiles) {
    await mkdir(path.dirname(staged.outputPackPath), { recursive: true });
    await rm(staged.outputPackPath, { force: true });
    await rm(staged.outputSqlitePath, { force: true });
    await writeFile(staged.outputSqlitePath, staged.sqliteBytes);
    await writeFile(staged.outputPackPath, staged.compressedBytes);
  }

  const manifestPublishedAt = optionalUtcDateString(fixture.manifest.publishedAt, "manifest.publishedAt") ?? buildPublishedAt();
  const manifestExpiresAt = optionalUtcDateString(fixture.manifest.expiresAt, "manifest.expiresAt")
    ?? buildExpiresAt(manifestPublishedAt);
  const boundedManifestExpiresAt = artifactFreshUntil != null
    && Date.parse(artifactFreshUntil) < Date.parse(manifestExpiresAt)
    && Date.parse(artifactFreshUntil) > Date.parse(manifestPublishedAt)
    ? artifactFreshUntil
    : manifestExpiresAt;
  const manifest = {
    ...(fixture.manifest.manifestVersion === 2
      ? {
          manifestVersion: 2,
          channel: requiredString(fixture.manifest.channel, "manifest.channel"),
          releaseSequence: optionalPositiveInteger(fixture.manifest.releaseSequence, "manifest.releaseSequence")
            ?? defaultReleaseSequence(),
          publishedAt: manifestPublishedAt,
          expiresAt: boundedManifestExpiresAt,
          keyId: requiredString(fixture.manifest.keyId, "manifest.keyId"),
        }
      : fixture.manifest.releaseSequence === undefined
        ? {}
        : {
            // fixture(v1) manifest도 fixture build spec이 선언한 releaseSequence를 명시적으로 싣는다.
            releaseSequence: requiredPositiveInteger(fixture.manifest.releaseSequence, "manifest.releaseSequence"),
          }),
    ttlSeconds: fixture.manifest.ttlSeconds,
    packs: manifestPacks,
  };
  if (fixture.manifest.activePack !== undefined) {
    manifest.activePack = fixture.manifest.activePack;
  }
  if (fixture.manifest.emergencyOverride !== undefined) {
    manifest.emergencyOverride = fixture.manifest.emergencyOverride;
  }
  if (fixture.manifest.manifestVersion === 2) {
    manifest.signature = manifestSignature(manifest, manifestPacks);
  }

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(outputDir, "current.json"), manifestJson);
  await writeFile(
    path.join(outputDir, "current.provenance.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      artifactKind: "datapack-field-provenance",
      manifestSha256: sha256(Buffer.from(manifestJson)),
      ...(candidateBuild ? { candidateBuild } : {}),
      packs: provenancePacks,
    }, null, 2)}\n`,
  );
}

async function loadFixtureModeInput(args, fixtureArg, authorityArgs, repositoryRoot) {
  if (authorityArgs.some((value) => value != null)) {
    throw new Error("candidate fixture override requires --build-spec");
  }
  const fixture = JSON.parse(await readFile(path.resolve(repositoryRoot, fixtureArg), "utf8"));
  rejectTestOnlyBuildInput(fixture);
  if (Object.hasOwn(fixture, "assemblyInputs")) {
    throw new Error("assembly inputs require --build-spec");
  }
  const hasProductionPack = fixture.packs?.some(({ artifactKind }) => artifactKind === "production");
  const fixtureChannel = fixture.manifest?.channel == null
    ? null
    : requiredString(fixture.manifest.channel, "manifest.channel");
  if (hasProductionPack) {
    if (process.env.EASYSUBWAY_DATAPACK_PRODUCTION_FIXTURE_VALIDATION_ONLY !== "true") {
      throw new Error("production fixture builds are validation-only; release builds require --build-spec");
    }
  }
  if (fixture.manifest.manifestVersion === 2 && (hasProductionPack || fixtureChannel === "production")) {
    fixture.manifest = {
      ...fixture.manifest,
      manifestVersion: 2,
      channel: fixtureChannel === "candidate" ? "candidate" : "dev",
      releaseSequence: fixture.manifest.releaseSequence ?? 1,
      publishedAt: fixture.manifest.publishedAt ?? buildPublishedAt(),
      ...(hasProductionPack
        ? { keyId: process.env.EASYSUBWAY_DATAPACK_SIGNING_KEY_ID?.trim() || "production-v1" }
        : {}),
    };
  }
  if (args["test-only-itx-admission"] != null) {
    const admissionPath = await resolveBuildInputPath(
      args["test-only-itx-admission"],
      "testOnlyItxAdmission",
      repositoryRoot,
    );
    const admissionBytes = await readFile(admissionPath);
    await materializeTestOnlyItxAdmission(fixture, JSON.parse(admissionBytes), admissionBytes);
  }
  return {
    fixture,
    candidateBuild: null,
    artifactFreshUntil: null,
    outputArtifactKind: hasProductionPack ? "fixture" : null,
    validationOnlyProductionFixture: false,
  };
}

async function applyCandidateFixtureOverrideInput({
  buildSpec,
  buildSpecBytes,
  accessibilityReplaySourceFixture,
  sourceFixture,
  sourceFixtureBytes,
  candidateFixtureOverrideArg,
  routeCoverageAuthorityArg,
  stationLineInputArg,
  routeEdgeInputArg,
  repositoryRoot,
  validationNow,
  artifactFreshUntil,
}) {
  const projectedFixture = await projectCandidateFixtureForAccessibilityAuthority({
    buildSpec,
    sourceFixture: accessibilityReplaySourceFixture,
    repositoryRoot,
  });
  const [candidateFixtureBytes, authorityBytes] = await Promise.all([
    readFile(await resolveBuildInputPath(
      candidateFixtureOverrideArg,
      "candidateFixtureOverride",
      repositoryRoot,
    )),
    readFile(await resolveBuildInputPath(
      routeCoverageAuthorityArg,
      "serverRouteCoverageAuthority",
      repositoryRoot,
    )),
  ]);
  const validated = validateCandidateFixtureOverride({
    authorityBytes,
    buildSpec,
    buildSpecBytes,
    candidateFixtureBytes,
    projectedFixture,
    sourceFixtureBytes,
  });
  const fixture = transferValidatedItxStationCatalogEvidence(
    sourceFixture,
    validated.fixture,
  );
  const overrideBinding = validated.binding;
  const [stationLineInputBytes, routeEdgeInputBytes, transferMetricsBytes] = await Promise.all([
    readFile(await resolveBuildInputPath(
      stationLineInputArg,
      "current full-capital station-line input",
      repositoryRoot,
    )),
    readFile(await resolveBuildInputPath(
      routeEdgeInputArg,
      "current full-capital route-edge input",
      repositoryRoot,
    )),
    readFile(await resolveBuildInputPath(
      "tools/datapack/release/current-transfer-topology-metrics.json",
      "current transfer topology metrics",
      repositoryRoot,
    )),
  ]);
  validateCurrentReleaseCandidateAccessibilityAuthorityReplay({
    authority: validated.authority,
    projectedFixture,
    stationLineInputBytes,
    routeEdgeInputBytes,
    transferMetricsBytes,
  });
  const isNationwide = buildSpec?.productionScopeId === "nationwide_routing_android_v1"
    && (Array.isArray(buildSpec?.sourceSnapshots) && buildSpec.sourceSnapshots.length > 10);
  const accessibilityFreshUntil = candidateOverrideAccessibilityFreshUntil({
    authority: validated.authority,
    stationLineInputBytes,
    validationNow,
    isNationwide,
  });
  const nextArtifactFreshUntil = new Date(Math.min(
    Date.parse(artifactFreshUntil),
    Date.parse(accessibilityFreshUntil),
  )).toISOString();
  return { fixture, overrideBinding, artifactFreshUntil: nextArtifactFreshUntil };
}

async function resolveCandidateBuildFreshnessAndProvenance({
  buildSpec,
  buildSpecBytes,
  sourceFixture,
  fixture,
  officialOdFareEvidence,
  overrideBinding,
  validationNow,
  artifactFreshUntil,
  validationOnlyProductionFixture,
  repositoryRoot,
}) {
  // #913: 시간표 원천 신선도를 팩 만료에 반영한다. inventory는 network edge 증거와 같은 결속 입력
  // (buildSpec.networkEdgeEvidence.sourceInventory, 바이트 sha 고정)이고 spec sourceInventorySha256과 같아야 한다.
  // 대상은 발행 범위인 전국 후보의 production 팩이다. 수도권 pilot 범위(capital_pilot_android_v1) 팩의 4호선 pilot trip은
  // 원천 표기가 없어 이 계산에 넣을 수 없고, 그 범위와 fixture 팩, 검증 전용 빌드(dev 채널 출력)는 발행 대상이 아니다.
  const productionPacks = (sourceFixture.packs ?? []).filter(({ artifactKind }) => artifactKind === "production");
  const skipReason = timetableFreshnessSkipReason({
    productionScopeId: buildSpec.productionScopeId, productionPacks, validationOnly: validationOnlyProductionFixture,
  });
  if (skipReason !== null) {
    return {
      fixture,
      candidateBuild: {
        ...candidateBuildProvenance(buildSpec, sha256(buildSpecBytes), officialOdFareEvidence, overrideBinding, validationNow),
        // 리뷰 F2: 시간표 신선도를 의도적으로 계산하지 않은 사유를 남긴다.
        artifactFreshness: { timetableFreshness: "SKIPPED", skipReason, freshUntil: artifactFreshUntil },
      },
      artifactFreshUntil,
      outputArtifactKind: validationOnlyProductionFixture ? "fixture" : null,
      validationOnlyProductionFixture,
    };
  }
  const [{ value: timetableInventory }, freshnessPolicyBytes, ledgerBytes, governancePolicyBytes] = await Promise.all([
    readPinnedBuildJson(buildSpec.networkEdgeEvidence?.sourceInventory, "buildSpec.networkEdgeEvidence.sourceInventory", undefined, repositoryRoot),
    readFile(path.join(repositoryRoot, "release/product-gates/datapack-freshness-sla.json")),
    readFile(path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json")),
    readFile(path.join(repositoryRoot, "tools/datapack/source-governance-policy.json")),
  ]);
  if (sha256(Buffer.from(JSON.stringify(timetableInventory))) !== buildSpec.sourceInventorySha256) {
    throw new Error("candidate timetable freshness inventory does not match buildSpec.sourceInventorySha256");
  }
  // #913 후속: 서버 번들 FINAL과 같은 입력·같은 계산으로 spec 인용 원천 전체의 정책 신선도를 구한다.
  const citedSourceFreshness = validateSourceSnapshotFreshness({
    buildSpec,
    snapshots: JSON.parse(ledgerBytes),
    policy: JSON.parse(freshnessPolicyBytes),
    evaluationAt: requiredUtcDateString(buildSpec.publishedAt, "buildSpec.publishedAt"),
    governancePolicy: JSON.parse(governancePolicyBytes),
    inventory: timetableInventory,
    governancePolicySha256: sha256(governancePolicyBytes),
    governancePolicyBytes,
  });
  const artifactFreshness = candidateArtifactFreshness({
    networkFreshUntil: artifactFreshUntil,
    citedSources: citedSourceFreshness.results,
    timetable: productionTimetableFreshness({
      packs: productionPacks,
      sourceSnapshots: buildSpec.sourceSnapshots,
      inventory: timetableInventory,
      freshnessPolicy: JSON.parse(freshnessPolicyBytes),
      evaluationAt: requiredUtcDateString(buildSpec.publishedAt, "buildSpec.publishedAt"),
      now: validationNow,
    }),
  });
  const resolvedFreshUntil = artifactFreshness.freshUntil;
  return {
    fixture,
    candidateBuild: {
      ...candidateBuildProvenance(
        buildSpec,
        sha256(buildSpecBytes),
        officialOdFareEvidence,
        overrideBinding,
        validationNow,
      ),
      artifactFreshness,
    },
    artifactFreshUntil: resolvedFreshUntil,
    outputArtifactKind: validationOnlyProductionFixture ? "fixture" : null,
    validationOnlyProductionFixture,
  };
}

async function loadBuildInput(
  args,
  officialOdFareAdmissions,
  officialOdFareAdmissionBytes,
  repositoryRoot = root,
) {
  const fixtureArg = args.fixture;
  const buildSpecArg = args["build-spec"];
  const candidateFixtureOverrideArg = args["candidate-fixture-override"];
  const routeCoverageAuthorityArg = args["server-route-coverage-authority"];
  const stationLineInputArg = args["current-capital-station-line-input"];
  const routeEdgeInputArg = args["current-capital-route-edge-input"];
  const authorityArgs = [
    candidateFixtureOverrideArg,
    routeCoverageAuthorityArg,
    stationLineInputArg,
    routeEdgeInputArg,
  ];
  if (authorityArgs.some((value) => value != null) && authorityArgs.some((value) => value == null)) {
    throw new Error("--candidate-fixture-override, --server-route-coverage-authority, --current-capital-station-line-input and --current-capital-route-edge-input must be provided together");
  }
  if ((fixtureArg == null) === (buildSpecArg == null)) {
    throw new Error("exactly one of --fixture or --build-spec is required");
  }
  if (fixtureArg != null) {
    return loadFixtureModeInput(args, fixtureArg, authorityArgs, repositoryRoot);
  }
  if (args["test-only-itx-admission"] != null) {
    throw new Error("--test-only-itx-admission cannot be used with --build-spec");
  }

  const buildSpecPath = await resolveBuildInputPath(buildSpecArg, "buildSpec", repositoryRoot);
  const buildSpecBytes = await readFile(buildSpecPath);
  const buildSpec = JSON.parse(buildSpecBytes);
  const sourceFixturePath = await resolveBuildInputPath(
    buildSpec.fixturePath,
    "buildSpec.fixturePath",
    repositoryRoot,
  );
  const sourceFixtureBytes = await readFile(sourceFixturePath);
  const boundFixture = JSON.parse(sourceFixtureBytes);
  assertBuildSpecFixtureSha256(buildSpec, sourceFixtureBytes, boundFixture);
  // #899: 팩이 sha로 결속한 외부 공식 stop_times를 펼친다(결속 불일치는 실패).
  const sourceFixture = expandExternalStopTimes(boundFixture, { repositoryRoot });
  rejectTestOnlyBuildInput(sourceFixture);
  const hasProductionPack = sourceFixture.packs?.some(({ artifactKind }) => artifactKind === "production") === true;
  const replaysAccessibilityAuthority = candidateFixtureOverrideArg != null;
  const accessibilityReplaySourceFixture = replaysAccessibilityAuthority
    ? structuredClone(sourceFixture)
    : null;
  const validationOnlyProductionFixture = hasProductionPack
    && !replaysAccessibilityAuthority
    && process.env.EASYSUBWAY_DATAPACK_BUILD_SPEC_VALIDATION_ONLY === "true";
  const validationNow = replaysAccessibilityAuthority
    ? candidateReplayNow(buildSpec)
    : candidateBuildNow();
  const candidateValidation = await validateCandidateBuildSpec(
    buildSpec,
    sourceFixture,
    officialOdFareAdmissions,
    officialOdFareAdmissionBytes,
    repositoryRoot,
    validationNow,
    { includePackAccessibilityFreshness: !replaysAccessibilityAuthority },
  );
  const { officialOdFareEvidence } = candidateValidation;
  if (hasProductionPack && !replaysAccessibilityAuthority && !validationOnlyProductionFixture) {
    throw new Error("production accessibility evidence mismatch: current full-capital authority is required");
  }
  let { artifactFreshUntil } = candidateValidation;
  let fixture = validationOnlyProductionFixture
    ? {
        ...sourceFixture,
        manifest: { ...sourceFixture.manifest, channel: "dev" },
      }
    : sourceFixture;
  let overrideBinding = null;
  if (candidateFixtureOverrideArg != null) {
    ({ fixture, overrideBinding, artifactFreshUntil } = await applyCandidateFixtureOverrideInput({
      buildSpec,
      buildSpecBytes,
      accessibilityReplaySourceFixture,
      sourceFixture,
      sourceFixtureBytes,
      candidateFixtureOverrideArg,
      routeCoverageAuthorityArg,
      stationLineInputArg,
      routeEdgeInputArg,
      repositoryRoot,
      validationNow,
      artifactFreshUntil,
    }));
  }
  return resolveCandidateBuildFreshnessAndProvenance({
    buildSpec,
    buildSpecBytes,
    sourceFixture,
    fixture,
    officialOdFareEvidence,
    overrideBinding,
    validationNow,
    artifactFreshUntil,
    validationOnlyProductionFixture,
    repositoryRoot,
  });
}

export async function projectCandidateFixtureForAccessibilityAuthority({
  buildSpec,
  sourceFixture,
  repositoryRoot = root,
  retainPreAuthorityRideOnly = true,
}) {
  if (typeof retainPreAuthorityRideOnly !== "boolean") {
    throw new TypeError("retainPreAuthorityRideOnly must be a boolean");
  }
  const trackedSourceFixture = expandExternalStopTimes(JSON.parse(await readFile(await resolveBuildInputPath(
    buildSpec?.fixturePath,
    "buildSpec.fixturePath",
    repositoryRoot,
  ))), { repositoryRoot });
  if (canonicalJson(sourceFixture) !== canonicalJson(trackedSourceFixture)) {
    throw new Error("accessibility replay source fixture mismatch");
  }
  const fixture = structuredClone(sourceFixture);
  const validationNow = candidateReplayNow(buildSpec);
  const officialOdFareAdmissionBytes = await readFile(
    path.join(repositoryRoot, "tools/datapack/official-od-fare-admission.json"),
  );
  const officialOdFareAdmissions = officialOdFareAdmissionsBySource(
    JSON.parse(officialOdFareAdmissionBytes.toString("utf8")),
  );
  await validateCandidateBuildSpec(
    structuredClone(buildSpec),
    fixture,
    officialOdFareAdmissions,
    officialOdFareAdmissionBytes,
    repositoryRoot,
    validationNow,
    { includePackAccessibilityFreshness: false },
  );
  const accessibilitySourceIds = [
    "kric-station-convenience-standard",
    "seoul-metro-accessibility",
  ];
  const [inputBytes, inventoryBytes] = await Promise.all([
    readFile(await resolveBuildInputPath(
      "tools/datapack/inputs/capital-pilot-production-source-input.json",
      "capital accessibility source input",
      repositoryRoot,
    )),
    readFile(await resolveBuildInputPath(
      buildSpec?.networkEdgeEvidence?.sourceInventory?.path,
      "source inventory",
      repositoryRoot,
    )),
  ]);
  const input = JSON.parse(inputBytes);
  const inventory = JSON.parse(inventoryBytes);
  const snapshotsBySourceId = new Map(await Promise.all(accessibilitySourceIds.map(async (sourceId) => {
    const inventorySources = inventory.sources?.filter(({ id }) => id === sourceId) ?? [];
    const candidateSources = buildSpec.sourceSnapshots?.filter((row) => row.sourceId === sourceId) ?? [];
    const evidence = inventorySources[0]?.accessibilityAdmissionEvidence;
    const snapshotPath = evidence?.snapshotPath;
    if (inventorySources.length !== 1 || candidateSources.length !== 1
      || typeof snapshotPath !== "string"
      || evidence.snapshotId !== candidateSources[0].snapshotId) {
      throw new Error(`candidate-selected ${sourceId} accessibility snapshot missing`);
    }
    const snapshotBytes = await readFile(await resolveBuildInputPath(
      snapshotPath,
      `candidate-selected ${sourceId} accessibility snapshot`,
      repositoryRoot,
    ));
    const snapshot = JSON.parse(snapshotBytes);
    if (snapshot.snapshotId !== candidateSources[0].snapshotId) {
      throw new Error(`candidate-selected ${sourceId} accessibility snapshot mismatch`);
    }
    return [sourceId, snapshot];
  })));
  const materializedInput = materializeAccessibilitySourceInput({
    input,
    kricSnapshot: snapshotsBySourceId.get("kric-station-convenience-standard"),
    seoulSnapshot: snapshotsBySourceId.get("seoul-metro-accessibility"),
  });
  const reviewedFixture = buildOfficialSourceFixture(inventory, materializedInput);
  const reviewedPack = reviewedFixture.packs?.find(({ id }) => id === "capital");
  if (reviewedFixture.packs?.filter(({ id }) => id === "capital").length !== 1 || !reviewedPack) {
    throw new Error("candidate-selected reviewed accessibility capital pack is invalid");
  }
  syncCanonicalAccessibilityEvidence(fixture, reviewedPack);
  if (retainPreAuthorityRideOnly) {
    retainPreAuthorityRideEdges(fixture, "candidate-selected canonical pack");
  }
  return fixture;
}

function candidateReplayNow(buildSpec) {
  return new Date(requiredUtcDateString(
    buildSpec?.publishedAt,
    "buildSpec.publishedAt",
  ));
}

export function validateCandidateFixtureOverride({
  authorityBytes,
  buildSpec,
  buildSpecBytes,
  candidateFixtureBytes,
  projectedFixture,
  sourceFixtureBytes,
}) {
  for (const [label, bytes] of Object.entries({
    authorityBytes,
    buildSpecBytes,
    candidateFixtureBytes,
    sourceFixtureBytes,
  })) {
    if (!Buffer.isBuffer(bytes)) throw new Error(`${label} must be bytes`);
  }
  let authority;
  let candidateFixture;
  try {
    authority = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(authorityBytes));
    candidateFixture = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(candidateFixtureBytes));
  } catch {
    throw new Error("candidate fixture override must be UTF-8 JSON");
  }
  const canonicalAuthority = canonicalCurrentReleaseCandidateAccessibilityAuthorityJson(authority);
  const canonicalFixture = canonicalCurrentReleaseCandidateFixtureJson(candidateFixture);
  if (authorityBytes.toString("utf8") !== canonicalAuthority
    || candidateFixtureBytes.toString("utf8") !== canonicalFixture) {
    throw new Error("candidate fixture override bytes are not canonical");
  }
  const buildSpecSha256 = sha256(buildSpecBytes);
  const sourceFixtureSha256 = sha256(sourceFixtureBytes);
  const candidateFixtureSha256 = sha256(candidateFixtureBytes);
  if (authority.buildInput.buildSpecSha256 !== buildSpecSha256
    || authority.buildInput.sourceFixtureSha256 !== sourceFixtureSha256
    || authority.buildInput.candidateFixtureSha256 !== candidateFixtureSha256
    || authority.candidate.candidateId !== buildSpec?.candidateId
    || authority.candidate.sourceSetSha256 !== buildSpec?.sourceSnapshotSetHash) {
    throw new Error("candidate fixture override authority binding mismatch");
  }
  const expected = rebuildCurrentReleaseCandidateFixture({ projectedFixture, authority });
  if (canonicalJson(expected) !== canonicalJson(candidateFixture)) {
    throw new Error("candidate fixture override projection mismatch");
  }
  return {
    authority,
    fixture: candidateFixture,
    binding: {
      sourceFixtureSha256,
      candidateFixtureSha256,
      serverRouteCoverageAuthoritySha256: authority.authoritySha256,
    },
  };
}

export function candidateOverrideAccessibilityFreshUntil({
  authority,
  stationLineInputBytes,
  routeEdgeInputBytes,
  validationNow,
  isNationwide = false,
}) {
  if (!Buffer.isBuffer(stationLineInputBytes)) {
    throw new TypeError("station-line input must be bytes");
  }
  if (!(validationNow instanceof Date) || Number.isNaN(validationNow.getTime())) {
    throw new TypeError("station-line input validation time is invalid");
  }
  if (routeEdgeInputBytes !== undefined && !Buffer.isBuffer(routeEdgeInputBytes)) {
    throw new TypeError("route-edge input must be bytes");
  }
  if (routeEdgeInputBytes !== undefined
    && sha256(routeEdgeInputBytes) !== authority?.buildInput?.routeEdgeInputSha256) {
    throw new Error("route-edge input identity mismatch");
  }
  let stationLineInput;
  try {
    stationLineInput = JSON.parse(new TextDecoder("utf-8", { fatal: true })
      .decode(stationLineInputBytes));
  } catch {
    throw new Error("station-line input must be UTF-8 JSON");
  }
  const evidenceRows = stationLineInput?.evidenceRows;
  if (sha256(stationLineInputBytes) !== authority?.buildInput?.stationLineInputSha256
    || canonicalJson(stationLineInput?.candidate) !== canonicalJson(authority?.candidate)
    || !Array.isArray(evidenceRows) || evidenceRows.length === 0) {
    throw new Error("station-line input identity mismatch");
  }
  const freshness = evidenceRows.map((row, index) => {
    requiredString(row?.sourceId, `station-line input evidenceRows[${index}].sourceId`);
    requiredString(
      row?.sourceSnapshotId,
      `station-line input evidenceRows[${index}].sourceSnapshotId`,
    );
    const capturedAt = requiredUtcDateString(
      row?.capturedAt,
      `station-line input evidenceRows[${index}].capturedAt`,
    );
    const freshUntil = requiredUtcDateString(
      row?.freshUntil,
      `station-line input evidenceRows[${index}].freshUntil`,
    );
    if (Date.parse(freshUntil) <= Date.parse(capturedAt)) {
      throw new Error("station-line input evidence freshness mismatch");
    }
    return { capturedAt, freshUntil };
  });
  const observedAt = new Date(Math.max(...freshness
    .map(({ capturedAt }) => Date.parse(capturedAt)))).toISOString();
  if (authority.buildInput.observedAt !== observedAt) {
    throw new Error("station-line input identity mismatch");
  }
  const materialization = materializeStationLineAccessibility({
    ...stationLineInput,
    observedAt,
  });
  // #866 D1: 닫힘 요구는 authority가 환승 간선 양끝 TRANSFER cell에만 건다(authority replay가 다시 확인한다).
  // 여기서는 materialization이 authority에 결속된 것과 같은지만 본다.
  if (materialization.materializationDigest !== authority.buildInput.materializationDigest) {
    throw new Error("station-line input identity mismatch");
  }
  const earliestFreshUntil = Math.min(...freshness
    .map(({ freshUntil }) => Date.parse(freshUntil)));
  const nationwide = isNationwide
    || authority?.candidate?.candidateId?.startsWith("nationwide-candidate")
    || authority?.candidate?.candidateId?.includes("five-region");
  if (!nationwide && earliestFreshUntil <= Math.max(validationNow.getTime(), Date.parse(observedAt))) {
    throw new Error("station-line input accessibility evidence is stale");
  }
  if (nationwide && earliestFreshUntil <= Date.parse(observedAt)) {
    throw new Error("station-line input accessibility evidence is stale");
  }
  return new Date(earliestFreshUntil).toISOString();
}

async function materializeTestOnlyItxAdmission(_fixture, admission, _admissionBytes) {
  validateTestOnlyItxAdmission(admission);
  if (Object.hasOwn(admission, "canonicalPackIdentity")) {
    throw new Error("test-only ITX legacy canonical pack identity is forbidden");
  }
  validateTestOnlyItxTimetableIdentity(admission);
  throw new Error("test-only ITX admission cannot create v19 route service evidence without an independently verified #2135 canonical tuple");
}

function validateTestOnlyItxAdmission(admission) {
  if (
    admission?.fixtureClass !== "TEST_ONLY"
    || admission?.artifactKind !== "deterministic-itx-cheongchun-admission-fixture"
  ) {
    throw new Error("--test-only-itx-admission requires the deterministic TEST_ONLY fixture");
  }
  if (
    admission.serviceClass !== "ITX_CHEONGCHUN"
    || admission.sourceIssue !== 2116
    || admission.admissionStatus !== "ADMITTED"
    || admission.admissionEligible !== true
    || admission.freshness?.status !== "FRESH"
  ) {
    throw new Error("test-only ITX admission must be FRESH and ADMITTED by #2116");
  }
  const freshUntil = requiredUtcDateString(
    admission.freshness.freshUntil,
    "testOnlyItxAdmission.freshness.freshUntil",
  );
  if (Date.parse(freshUntil) <= candidateBuildNow().getTime()) {
    throw new Error("test-only ITX admission freshness must be in the future");
  }
  return freshUntil;
}

function validateTestOnlyItxTimetableIdentity(admission) {
  if (admission.timetableArtifactIdentity?.sha256Source !== "FIXTURE_FILE_BYTES") {
    throw new Error("test-only ITX timetable identity must hash fixture file bytes");
  }
}

function rejectTestOnlyBuildInput(fixture) {
  if (fixture?.fixtureClass === "TEST_ONLY") {
    throw new Error("TEST_ONLY artifact cannot be used as datapack build input");
  }
}

function assertBuildSpecFixtureSha256(buildSpec, sourceFixtureBytes, sourceFixture = undefined) {
  const hasNativeAdmission = Array.isArray(buildSpec?.sourceSnapshots)
    && buildSpec.sourceSnapshots.some((snapshot) =>
      Object.hasOwn(snapshot ?? {}, "admissionRecordSha256s"));
  const hasAssemblyInputs = Object.hasOwn(sourceFixture ?? {}, "assemblyInputs");
  const fixtureSha256 = buildSpec?.fixtureSha256;
  if (fixtureSha256 === undefined && !hasNativeAdmission && !hasAssemblyInputs) return;
  if (typeof fixtureSha256 !== "string" || !/^[a-f0-9]{64}$/.test(fixtureSha256)) {
    throw new Error("buildSpec.fixtureSha256 must be a lowercase SHA-256");
  }
  if (fixtureSha256 !== sha256(sourceFixtureBytes)) {
    throw new Error("buildSpec.fixtureSha256 must match source fixture bytes");
  }
}

async function validateCandidateBuildSpec(
  buildSpec,
  fixture,
  admissions,
  admissionBytes,
  repositoryRoot = root,
  now = candidateBuildNow(),
  { includePackAccessibilityFreshness = true } = {},
) {
  if (typeof includePackAccessibilityFreshness !== "boolean") {
    throw new TypeError("candidate accessibility freshness mode is invalid");
  }
  if (!buildSpec || typeof buildSpec !== "object" || Array.isArray(buildSpec)) {
    throw new Error("buildSpec must be an object");
  }
  if (buildSpec.schemaVersion !== 1) {
    throw new Error("buildSpec.schemaVersion must be 1");
  }
  if (requiredString(buildSpec.artifactKind, "buildSpec.artifactKind") !== candidateBuildSpecArtifactKind) {
    throw new Error(`buildSpec.artifactKind must be ${candidateBuildSpecArtifactKind}`);
  }
  requiredString(buildSpec.candidateId, "buildSpec.candidateId");
  requiredString(buildSpec.productionScopeId, "buildSpec.productionScopeId");
  applyCandidateReleaseIdentity(buildSpec, fixture);
  await resolveBuildInputPath(buildSpec.fixturePath, "buildSpec.fixturePath", repositoryRoot);
  requiredStringArray(buildSpec.sourceSnapshotIds, "buildSpec.sourceSnapshotIds");
  const sourceSnapshots = requiredSourceSnapshots(
    buildSpec.sourceSnapshots,
    "buildSpec.sourceSnapshots",
    now,
  );
  const hasNativeAdmissions = sourceSnapshots.some((snapshot) => snapshot.admissionRecordSha256s);
  const hasAssemblyInputs = Object.hasOwn(fixture, "assemblyInputs");
  if (hasNativeAdmissions || hasAssemblyInputs) {
    const inputBytes = Object.fromEntries(await Promise.all(Object.entries(NATIONWIDE_CANDIDATE_INPUT_PATHS)
      .map(async ([name, relative]) => [name, await readFile(path.join(repositoryRoot, relative))])));
    inputBytes.productionScope = await readFile(path.join(repositoryRoot, buildSpec.productionScope.path));
    validateNationwideCandidateSourceSet({ candidate: buildSpec, inputBytes });
    if (hasAssemblyInputs) {
      assertNationwideAssemblyInputs({
        assemblyInputs: fixture.assemblyInputs,
        expectedSourceIds: buildSpec.assemblySourceIds,
        selectedSources: JSON.parse(inputBytes.fanIn).selectedSources,
      });
    }
  }
  assertSourceSnapshotSet(buildSpec.sourceSnapshotIds, sourceSnapshots);
  for (const field of candidateBuildSpecHashFields) {
    sha256HexString(buildSpec[field], `buildSpec.${field}`);
  }
  const builderGitSha = requiredString(buildSpec.builderGitSha, "buildSpec.builderGitSha");
  if (!/^[a-f0-9]{7,40}$/i.test(builderGitSha)) {
    throw new Error("buildSpec.builderGitSha must be a git sha");
  }
  requiredString(buildSpec.builderVersion, "buildSpec.builderVersion");
  await validateCandidateProductionScope(buildSpec, fixture, { repositoryRoot });
  const artifactFreshUntil = await applyCandidateNetworkEdgeProjectionInternal(
    buildSpec,
    fixture,
    { repositoryRoot, now, includePackAccessibilityFreshness },
  );
  return {
    officialOdFareEvidence: validateOfficialOdFareEvidence(
      buildSpec.officialOdFareEvidence,
      fixture,
      admissions,
      admissionBytes,
    ),
    artifactFreshUntil,
  };
}

export async function validateCandidateProductionScope(buildSpec, fixture, { repositoryRoot = root } = {}) {
  const policyPath = path.join(repositoryRoot, "tools/datapack/nationwide-coverage-targets.json");
  const policyBytes = await readFile(policyPath);
  if (buildSpec.productionScopePolicy?.path !== "tools/datapack/nationwide-coverage-targets.json"
    || buildSpec.productionScopePolicy?.sha256 !== sha256(policyBytes)) {
    throw new Error("buildSpec production scope policy identity mismatch");
  }
  const retiredPolicy = JSON.parse(policyBytes);
  assertNoRetiredTransitReferences(fixture, retiredPolicy.inactiveLineExclusions);
}

export function applyCandidateReleaseIdentity(buildSpec, fixture) {
  const publishedAt = requiredUtcDateString(buildSpec.publishedAt, "buildSpec.publishedAt");
  const releaseSequence = requiredPositiveInteger(
    buildSpec.releaseSequence,
    "buildSpec.releaseSequence",
  );
  const manifest = fixture?.manifest;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("fixture.manifest must be an object");
  }
  if (
    manifest.publishedAt !== undefined
    && requiredUtcDateString(manifest.publishedAt, "manifest.publishedAt") !== publishedAt
  ) {
    throw new Error("manifest.publishedAt must match buildSpec.publishedAt");
  }
  if (
    manifest.releaseSequence !== undefined
    && requiredPositiveInteger(manifest.releaseSequence, "manifest.releaseSequence") !== releaseSequence
  ) {
    throw new Error("manifest.releaseSequence must match buildSpec.releaseSequence");
  }
  Object.assign(manifest, { publishedAt, releaseSequence });
  return { publishedAt, releaseSequence };
}

export async function applyCandidateNetworkEdgeProjection(
  buildSpec,
  fixture,
  { repositoryRoot = root, now = candidateBuildNow() } = {},
) {
  return applyCandidateNetworkEdgeProjectionInternal(buildSpec, fixture, {
    repositoryRoot,
    now,
    includePackAccessibilityFreshness: true,
  });
}

export async function admittedTrackedIncheonAccessibilityEvidence(reference, {
  sourceInventory,
  topologySnapshot,
  repositoryRoot = root,
  topologyMode = "exact-current",
  now = candidateBuildNow(),
} = {}) {
  const pinned = await readPinnedBuildJson(
    reference,
    "registered Incheon accessibility snapshot",
    ["path", "sha256", "snapshotId"],
    repositoryRoot,
  );
  const admission = admittedIncheonAccessibilityEvidence({
    sourceInventory,
    snapshot: pinned.value,
    snapshotBytes: pinned.bytes,
    topologySnapshot,
    topologyMode,
    now,
  });
  if (pinned.pinned.snapshotId !== admission.snapshotId
    || pinned.pinned.path !== admission.snapshotPath) {
    throw new Error("pinned Incheon accessibility admission identity mismatch");
  }
  return admission;
}

export async function admittedRegisteredIncheonAccessibilityEvidence(buildSpec, {
  sourceInventory,
  topologySnapshot,
  repositoryRoot = root,
  topologyMode = "exact-current",
  now = candidateBuildNow(),
} = {}) {
  const validatedProjections = requiredSourceSnapshots(
    buildSpec?.sourceSnapshots,
    "buildSpec.sourceSnapshots",
    now,
  ).filter(({ sourceId }) => sourceId === incheonAccessibilitySourceId);
  const projections = buildSpec.sourceSnapshots.filter(
    ({ sourceId }) => sourceId === incheonAccessibilitySourceId,
  );
  if (validatedProjections.length !== 1 || projections.length !== 1
    || validatedProjections[0].snapshotId !== projections[0].snapshotId) {
    throw new Error("buildSpec requires exactly one registered Incheon accessibility projection");
  }
  const [projection] = projections;
  const sourceSnapshotIds = requiredStringArray(
    buildSpec?.sourceSnapshotIds,
    "buildSpec.sourceSnapshotIds",
  );
  if (sourceSnapshotIds.filter((snapshotId) => snapshotId === projection.snapshotId).length !== 1) {
    throw new Error("buildSpec requires the registered Incheon accessibility snapshot exactly once");
  }
  const ledgerRow = await validateRegisteredIncheonAccessibilityLedgerProjection(buildSpec, projection, repositoryRoot);
  const source = sourceInventory?.sources?.find(({ id }) => id === incheonAccessibilitySourceId);
  const registration = source?.registrationEvidence;
  const admission = await admittedTrackedIncheonAccessibilityEvidence({
    path: `tools/datapack/sources/${registration?.snapshotId}.json`,
    sha256: registration?.snapshotFileSha256,
    snapshotId: registration?.snapshotId,
  }, {
    sourceInventory,
    topologySnapshot,
    repositoryRoot,
    topologyMode,
    now,
  });
  const snapshotPath = `tools/datapack/sources/${admission.snapshotId}.json`;
  const requestedPath = path.resolve(repositoryRoot, snapshotPath);
  const metadata = await lstat(requestedPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("registered Incheon accessibility snapshot must be a regular non-symlink file");
  }
  const snapshotBytes = await readFile(requestedPath);
  const snapshot = JSON.parse(snapshotBytes);
  const admittedRegistration = admission.source.registrationEvidence;
  if (projection.snapshotId !== admission.snapshotId
    || ledgerRow.contentSha256 !== admittedRegistration.contentSha256
    || ledgerRow.contentSha256 !== admission.evidenceHash
    || projection.rawObjectUri !== admittedRegistration.rawObjectUri
    || projection.rawSha256 !== admittedRegistration.rawObjectSha256
    || projection.schemaFingerprint !== admittedRegistration.normalizedSchemaFingerprint
    || projection.adminReviewRecordHash !== admittedRegistration.adminReviewRecordHash
    || projection.licenseStatus !== "PASS"
    || projection.redistributionAllowed !== true
    || projection.credentialRedacted !== true
    || projection.snapshotStatus !== "LOCKED") {
    throw new Error("registered Incheon accessibility projection does not match admission");
  }
  return { admission, projection, snapshot, snapshotBytes };
}

async function validateRegisteredIncheonAccessibilityLedgerProjection(
  buildSpec,
  projection,
  repositoryRoot,
) {
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  const metadata = await lstat(ledgerPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("registered Incheon source snapshot ledger must be a regular non-symlink file");
  }
  const ledgerBytes = await readFile(ledgerPath);
  const ledger = JSON.parse(ledgerBytes);
  if (!Array.isArray(ledger)) throw new Error("registered Incheon source snapshot ledger is invalid");
  const selectedIds = requiredStringArray(buildSpec.sourceSnapshotIds, "buildSpec.sourceSnapshotIds");
  const selectedIdSet = new Set(selectedIds);
  const selected = ledger.filter(({ snapshotId }) => selectedIdSet.has(snapshotId));
  if (selected.length !== selectedIds.length
    || new Set(selected.map(({ snapshotId }) => snapshotId)).size !== selectedIds.length
    || sha256(Buffer.from(JSON.stringify(selected))) !== buildSpec.sourceSnapshotSetHash) {
    throw new Error("buildSpec source snapshot set is not bound to the tracked ledger");
  }
  const rows = selected.filter(({ sourceId }) => sourceId === incheonAccessibilitySourceId);
  if (rows.length !== 1 || rows[0].snapshotId !== projection.snapshotId) {
    throw new Error("registered Incheon accessibility ledger selection is invalid");
  }
  const row = rows[0];
  const expected = Object.fromEntries([
    "snapshotId", "sourceId", "rawObjectUri", "rawSha256", "redactedRequestFingerprint",
    "schemaFingerprint", "licenseStatus", "redistributionAllowed", "adminReviewRecordHash",
    "snapshotStatus", "credentialRedacted", "freshnessExpiresAt", "rawRetentionExpiresAt",
    "governancePolicyVersion", "governancePolicySha256",
  ].map((key) => [key, row[key]]));
  if (!isDeepStrictEqual(projection, expected)) {
    throw new Error("registered Incheon accessibility projection does not match tracked ledger");
  }
  return row;
}

export function validateRegisteredIncheonAccessibilityFixture(
  packs,
  { admission, projection },
  now = candidateBuildNow(),
) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())
    || admission?.source?.id !== incheonAccessibilitySourceId
    || admission.source.requiredForProductionPack !== true
    || admission.source.productionUseAllowed !== true
    || admission.source.license?.redistributionAllowed !== true
    || !/^[a-f0-9]{64}$/u.test(admission.evidenceHash ?? "")
    || admission.source.registrationEvidence?.contentSha256 !== admission.evidenceHash
    || projection?.snapshotId !== admission.snapshotId
    || projection.rawObjectUri !== admission.source.registrationEvidence?.rawObjectUri
    || projection.rawSha256 !== admission.source.registrationEvidence?.rawObjectSha256
    || projection.schemaFingerprint !== admission.source.registrationEvidence?.normalizedSchemaFingerprint
    || projection.adminReviewRecordHash !== admission.source.registrationEvidence?.adminReviewRecordHash
    || projection.snapshotStatus !== "LOCKED"
    || projection.licenseStatus !== "PASS"
    || projection.redistributionAllowed !== true
    || projection.credentialRedacted !== true
    || Date.parse(projection.freshnessExpiresAt) <= now.getTime()) {
    throw new Error("registered Incheon accessibility projection is invalid or stale");
  }
  for (const row of packs.flatMap((pack) => [
    ...(pack?.facilities ?? []),
    ...(pack?.stationFacilityEvidence ?? []),
  ]).filter(({ sourceId }) => sourceId === incheonAccessibilitySourceId)) {
    if (row.sourceId !== admission.source.id
      || row.sourceSnapshotId !== admission.snapshotId
      || row.evidenceHash !== admission.evidenceHash) {
      throw new Error("registered Incheon accessibility row does not match admission");
    }
  }
  return validateProductionIncheonAccessibilityFixture(packs, admission);
}

async function applyCandidateNetworkEdgeProjectionInternal(
  buildSpec,
  fixture,
  {
    repositoryRoot = root,
    now = candidateBuildNow(),
    includePackAccessibilityFreshness,
  },
) {
  const projectionRoot = path.resolve(repositoryRoot);
  const itxTopologyEvidence = await validateTrackedItxTopologyEvidence(
    buildSpec,
    fixture,
    projectionRoot,
  );
  return validateAndApplyNetworkEdgeProvenance(
    buildSpec,
    fixture,
    itxTopologyEvidence,
    projectionRoot,
    now,
    includePackAccessibilityFreshness,
  );
}

function candidateBuildProvenance(
  buildSpec,
  buildSpecSha256,
  officialOdFareEvidence,
  overrideBinding = null,
  validationNow = candidateBuildNow(),
) {
  const normalizedHashes = Object.fromEntries(candidateBuildSpecHashFields.map((field) => [
    field,
    sha256HexString(buildSpec[field], `buildSpec.${field}`),
  ]));
  return {
    schemaVersion: buildSpec.schemaVersion,
    artifactKind: requiredString(buildSpec.artifactKind, "buildSpec.artifactKind"),
    candidateId: requiredString(buildSpec.candidateId, "buildSpec.candidateId"),
    productionScopeId: requiredString(buildSpec.productionScopeId, "buildSpec.productionScopeId"),
    publishedAt: requiredUtcDateString(buildSpec.publishedAt, "buildSpec.publishedAt"),
    releaseSequence: requiredPositiveInteger(buildSpec.releaseSequence, "buildSpec.releaseSequence"),
    buildSpecSha256,
    sourceSnapshotIds: requiredStringArray(buildSpec.sourceSnapshotIds, "buildSpec.sourceSnapshotIds"),
    sourceSnapshots: requiredSourceSnapshots(
      buildSpec.sourceSnapshots,
      "buildSpec.sourceSnapshots",
      validationNow,
    ),
    sourceSnapshotSetHash: normalizedHashes.sourceSnapshotSetHash,
    approvedAliasLedgerHash: normalizedHashes.approvedAliasLedgerHash,
    facilityEvidenceLedgerHash: normalizedHashes.facilityEvidenceLedgerHash,
    routeEvidenceLedgerHash: normalizedHashes.routeEvidenceLedgerHash,
    approvedOverrideSetHash: normalizedHashes.approvedOverrideSetHash,
    sourceInventorySha256: normalizedHashes.sourceInventorySha256,
    builderGitSha: requiredString(buildSpec.builderGitSha, "buildSpec.builderGitSha"),
    builderVersion: requiredString(buildSpec.builderVersion, "buildSpec.builderVersion"),
    ...(overrideBinding ? {
      sourceFixtureSha256: sha256HexString(
        overrideBinding.sourceFixtureSha256,
        "candidate fixture override sourceFixtureSha256",
      ),
      candidateFixtureSha256: sha256HexString(
        overrideBinding.candidateFixtureSha256,
        "candidate fixture override candidateFixtureSha256",
      ),
      serverRouteCoverageAuthoritySha256: sha256HexString(
        overrideBinding.serverRouteCoverageAuthoritySha256,
        "candidate fixture override serverRouteCoverageAuthoritySha256",
      ),
    } : {}),
    ...(buildSpec.itxTopologyEvidenceSha256
      ? { itxTopologyEvidenceSha256: sha256HexString(
          buildSpec.itxTopologyEvidenceSha256,
          "buildSpec.itxTopologyEvidenceSha256",
        ) }
      : {}),
    ...(buildSpec.networkEdgeEvidence
      ? { networkEdgeEvidence: candidateNetworkEdgeEvidence(
          buildSpec.networkEdgeEvidence,
          validationNow,
          overrideBinding == null,
        ) }
      : {}),
    ...(officialOdFareEvidence ? { officialOdFareEvidence } : {}),
  };
}

const currentNetworkEdgeEvidenceKeys = Object.freeze([
  "sourceInventory",
  "capitalTopology",
  "capitalTopologyAdmission",
  "capitalTopologyCandidate",
  "capitalTopologyReverification",
  "itxCoverageContract",
]);

function exactNetworkEdgeEvidenceKeys(evidence) {
  return [
    ...currentNetworkEdgeEvidenceKeys,
    ...(evidence?.itxCurrentTopologyAdmission == null ? [] : ["itxCurrentTopologyAdmission"]),
    ...(evidence?.incheonTimetables == null ? [] : ["incheonTimetables"]),
  ];
}

export function candidateNetworkEdgeEvidence(evidence, validationNow = candidateBuildNow(), requireFresh = true) {
  assertExactKeys(
    evidence,
    exactNetworkEdgeEvidenceKeys(evidence),
    "buildSpec.networkEdgeEvidence",
  );
  const sourceInventory = pinnedBuildInput(evidence.sourceInventory, "buildSpec.networkEdgeEvidence.sourceInventory");
  const capitalTopology = pinnedBuildInput(
    evidence.capitalTopology,
    "buildSpec.networkEdgeEvidence.capitalTopology",
    ["path", "sha256", "snapshotId"],
  );
  const itxCoverageContract = pinnedBuildInput(
    evidence.itxCoverageContract,
    "buildSpec.networkEdgeEvidence.itxCoverageContract",
  );
  const capitalTopologyReverification = pinnedBuildInput(
    evidence.capitalTopologyReverification,
    "buildSpec.networkEdgeEvidence.capitalTopologyReverification",
  );
  const capitalTopologyCandidate = pinnedBuildInput(
    evidence.capitalTopologyCandidate,
    "buildSpec.networkEdgeEvidence.capitalTopologyCandidate",
    ["path", "sha256", "snapshotId"],
  );
  const itxCurrentTopologyAdmission = evidence.itxCurrentTopologyAdmission == null
    ? null
    : pinnedBuildInput(
        evidence.itxCurrentTopologyAdmission,
        "buildSpec.networkEdgeEvidence.itxCurrentTopologyAdmission",
      );
  if (!evidence?.incheonTimetables || typeof evidence.incheonTimetables !== "object") {
    throw new Error("production build requires pinned Incheon timetable evidence");
  }
  assertExactKeys(evidence.incheonTimetables, ["line1", "line2"],
    "buildSpec.networkEdgeEvidence.incheonTimetables");
  const incheonTimetables = Object.fromEntries([1, 2].map((lineNumber) => [`line${lineNumber}`,
    pinnedBuildInput(evidence.incheonTimetables[`line${lineNumber}`],
      `buildSpec.networkEdgeEvidence.incheonTimetables.line${lineNumber}`, ["path", "sha256", "snapshotId"])]));
  return {
    sourceInventorySha256: sourceInventory.sha256,
    capitalTopologySnapshotId: capitalTopology.snapshotId,
    capitalTopologySha256: capitalTopology.sha256,
    capitalTopologyCandidateSnapshotId: capitalTopologyCandidate.snapshotId,
    capitalTopologyCandidateSha256: capitalTopologyCandidate.sha256,
    capitalTopologyReverificationSha256: capitalTopologyReverification.sha256,
    capitalTopologyAdmission: candidateCapitalTopologyAdmission(
      evidence.capitalTopologyAdmission,
      validationNow,
      requireFresh,
    ),
    itxCoverageContractSha256: itxCoverageContract.sha256,
    ...(itxCurrentTopologyAdmission == null
      ? {}
      : { itxCurrentTopologyAdmissionSha256: itxCurrentTopologyAdmission.sha256 }),
    incheonTimetableSnapshotIds: Object.fromEntries([1, 2].map((lineNumber) => [
      `line${lineNumber}`, incheonTimetables[`line${lineNumber}`].snapshotId,
    ])),
  };
}

function candidateCapitalTopologyAdmission(admission, validationNow = candidateBuildNow(), requireFresh = true) {
  if (admission == null) throw new Error("production build requires capital topology edge admission");
  assertExactKeys(
    admission,
    ["schemaVersion", "artifactKind", "issue", "status", "snapshotId", "contentSha256", "reviewedAt", "reverifiedAt", "freshUntil"],
    "buildSpec.networkEdgeEvidence.capitalTopologyAdmission",
  );
  const normalized = {
    schemaVersion: requiredInteger(admission.schemaVersion, "capital topology edge admission schemaVersion"),
    artifactKind: requiredString(admission.artifactKind, "capital topology edge admission artifactKind"),
    issue: requiredInteger(admission.issue, "capital topology edge admission issue"),
    status: requiredString(admission.status, "capital topology edge admission status"),
    snapshotId: requiredString(admission.snapshotId, "capital topology edge admission snapshotId"),
    contentSha256: sha256HexString(admission.contentSha256, "capital topology edge admission contentSha256"),
    reviewedAt: requiredUtcDateString(admission.reviewedAt, "capital topology edge admission reviewedAt"),
    reverifiedAt: requiredUtcDateString(admission.reverifiedAt, "capital topology edge admission reverifiedAt"),
    freshUntil: requiredUtcDateString(admission.freshUntil, "capital topology edge admission freshUntil"),
  };
  if (normalized.schemaVersion !== 1
    || normalized.artifactKind !== "capital-network-edge-admission"
    || normalized.issue !== 2649
    || normalized.status !== "ADMITTED") {
    throw new Error("capital topology edge admission identity is invalid");
  }
  if (!(validationNow instanceof Date) || Number.isNaN(validationNow.getTime())) {
    throw new TypeError("capital topology admission validation time is invalid");
  }
  const now = validationNow.getTime();
  if (Date.parse(normalized.reviewedAt) > Date.parse(normalized.reverifiedAt)) {
    throw new Error("capital topology edge admission review order is invalid");
  }
  if (Date.parse(normalized.reverifiedAt) > now) throw new Error("capital topology edge admission is future-dated");
  if (requireFresh && Date.parse(normalized.freshUntil) <= now) throw new Error("capital topology edge admission is stale");
  return normalized;
}

function pinnedBuildInput(reference, label, keys = ["path", "sha256"]) {
  assertExactKeys(reference, keys, label);
  return {
    path: requiredString(reference.path, `${label}.path`),
    sha256: sha256HexString(reference.sha256, `${label}.sha256`),
    ...(reference.snapshotId === undefined
      ? {}
      : { snapshotId: requiredString(reference.snapshotId, `${label}.snapshotId`) }),
  };
}

async function readPinnedBuildJson(reference, label, keys, repositoryRoot = root) {
  const pinned = pinnedBuildInput(reference, label, keys);
  const requestedPath = path.resolve(repositoryRoot, pinned.path);
  const metadata = await lstat(requestedPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label}.path must be a regular non-symlink file`);
  }
  const bytes = await readFile(await resolveBuildInputPath(
    pinned.path,
    `${label}.path`,
    repositoryRoot,
  ));
  if (sha256(bytes) !== pinned.sha256) throw new Error(`${label}.sha256 must match tracked input bytes`);
  return { bytes, pinned, value: JSON.parse(bytes) };
}

async function validateAndApplyNetworkEdgeProvenance(
  buildSpec,
  fixture,
  itxTopologyEvidence,
  repositoryRoot = root,
  now = candidateBuildNow(),
  includePackAccessibilityFreshness = true,
) {
  if (typeof includePackAccessibilityFreshness !== "boolean") {
    throw new TypeError("network edge accessibility freshness mode is invalid");
  }
  const evidence = buildSpec.networkEdgeEvidence;
  if (evidence == null) {
    if (fixture.packs?.some(({ artifactKind }) => artifactKind === "production")) {
      throw new Error("production build requires network edge evidence");
    }
    return null;
  }
  if (evidence.capitalTopologyAdmission == null) {
    throw new Error("production build requires capital topology edge admission");
  }
  assertExactKeys(
    evidence,
    exactNetworkEdgeEvidenceKeys(evidence),
    "buildSpec.networkEdgeEvidence",
  );
  const sourceInventory = await readPinnedBuildJson(
    evidence.sourceInventory,
    "buildSpec.networkEdgeEvidence.sourceInventory",
    undefined,
    repositoryRoot,
  );
  if (sha256(Buffer.from(JSON.stringify(sourceInventory.value)))
    !== sha256HexString(buildSpec.sourceInventorySha256, "buildSpec.sourceInventorySha256")) {
    throw new Error("network edge source inventory must match buildSpec.sourceInventorySha256");
  }
  const capitalTopology = await readPinnedBuildJson(
    evidence.capitalTopology,
    "buildSpec.networkEdgeEvidence.capitalTopology",
    ["path", "sha256", "snapshotId"],
    repositoryRoot,
  );
  const capitalTopologyReverification = await readPinnedBuildJson(
    evidence.capitalTopologyReverification,
    "buildSpec.networkEdgeEvidence.capitalTopologyReverification",
    undefined,
    repositoryRoot,
  );
  const capitalTopologyCandidate = await readPinnedBuildJson(
    evidence.capitalTopologyCandidate,
    "buildSpec.networkEdgeEvidence.capitalTopologyCandidate",
    ["path", "sha256", "snapshotId"],
    repositoryRoot,
  );
  const itxContract = await readPinnedBuildJson(
    evidence.itxCoverageContract,
    "buildSpec.networkEdgeEvidence.itxCoverageContract",
    undefined,
    repositoryRoot,
  );
  const itxCurrentTopologyAdmission = evidence.itxCurrentTopologyAdmission == null
    ? null
    : await readPinnedBuildJson(
        evidence.itxCurrentTopologyAdmission,
        "buildSpec.networkEdgeEvidence.itxCurrentTopologyAdmission",
        undefined,
        repositoryRoot,
      );
  const topology = loadCapitalRouteTopologySnapshot(capitalTopology.value);
  const candidateTopologyInput = loadCapitalRouteTopologySnapshot(capitalTopologyCandidate.value);
  const candidateTopology = requireCurrentSourceSeparatedCapitalTopology(candidateTopologyInput);
  const incheonSource = sourceInventory.value.sources?.find(
    ({ id }) => id === "incheon-transit-station-info",
  );
  if (!incheonSource?.routeMapAdmissionEvidence) {
    throw new Error("production build requires pinned Incheon topology evidence");
  }
  const incheonTopology = await readPinnedBuildJson(
    {
      path: incheonSource.routeMapAdmissionEvidence.snapshotPath,
      sha256: incheonSource.routeMapAdmissionEvidence.snapshotSha256,
    },
    "buildSpec.networkEdgeEvidence.incheonTopology",
    undefined,
    repositoryRoot,
  );
  const incheonAdmission = admittedIncheonTopologyEvidence({
    sourceInventory: sourceInventory.value,
    snapshot: incheonTopology.value,
    snapshotBytes: incheonTopology.bytes,
    now,
    requireFresh: includePackAccessibilityFreshness,
  });
  const registeredIncheonAccessibility = await admittedRegisteredIncheonAccessibilityEvidence(buildSpec, {
    sourceInventory: sourceInventory.value,
    topologySnapshot: incheonTopology.value,
    repositoryRoot,
    topologyMode: "registered-topology-successor",
    now,
  });
  const incheonAccessibilityAdmission = registeredIncheonAccessibility.admission;
  const incheonTimetablePins = await Promise.all([1, 2].map(async (lineNumber) => {
    const pinned = await readPinnedBuildJson(evidence.incheonTimetables[`line${lineNumber}`],
      `buildSpec.networkEdgeEvidence.incheonTimetables.line${lineNumber}`,
      ["path", "sha256", "snapshotId"], repositoryRoot);
    return [lineNumber, pinned];
  }));
  const incheonTimetableSnapshots = Object.fromEntries(incheonTimetablePins.map(([lineNumber, pinned]) =>
    [lineNumber, pinned.value]));
  const incheonTimetableAdmission = admittedIncheonTimetableEvidence({
    inventory: sourceInventory.value,
    topologySnapshot: { ...incheonTopology.value, snapshotId: incheonAdmission.snapshotId },
    timetableSnapshots: incheonTimetableSnapshots,
    now,
    requireFresh: includePackAccessibilityFreshness,
  });
  for (const [lineNumber, pinned] of incheonTimetablePins) {
    const admitted = incheonTimetableAdmission.lines.find(({ config }) => config.lineNumber === lineNumber);
    if (pinned.pinned.snapshotId !== admitted.source.scheduleAdmissionEvidence.snapshotId) {
      throw new Error("pinned Incheon timetable admission identity mismatch");
    }
  }
  validateSourceSeparatedCurrentTopology({
    capitalTopology: candidateTopology,
    incheonSnapshot: incheonTopology.value,
  });
  const expectedTopologyFields = JSON.stringify(["branch_name", "distance_meters", "line", "network_edges", "station_name"]);
  if ([topology, candidateTopology].some((snapshot) =>
    JSON.stringify([...(snapshot.fieldsProvided ?? [])].sort(compareStrings)) !== expectedTopologyFields)) {
    throw new Error("capital topology fieldsProvided is invalid");
  }
  const topologyAdmission = candidateCapitalTopologyAdmission(
    evidence.capitalTopologyAdmission,
    now,
    includePackAccessibilityFreshness,
  );
  if (topologyAdmission.snapshotId !== capitalTopologyCandidate.pinned.snapshotId
    || topologyAdmission.contentSha256 !== candidateTopology.contentSha256) {
    throw new Error("capital topology edge admission does not match pinned snapshot");
  }
  validateCapitalTopologyReverification(
    capitalTopologyReverification.value,
    topology,
    candidateTopology,
    topologyAdmission,
    capitalTopologyCandidate.pinned.snapshotId,
    capitalTopology.pinned.snapshotId,
  );
  const capitalAdmissions = admittedCapitalLineEvidence(
    sourceInventory.value,
    candidateTopology,
    capitalTopologyCandidate.pinned.snapshotId,
    topologyAdmission.reviewedAt,
    now,
    includePackAccessibilityFreshness,
  );
  const itxAdmission = await admittedItxNetworkEdgeEvidence(
    itxContract.value,
    itxTopologyEvidence,
    itxCurrentTopologyAdmission?.value ?? null,
    repositoryRoot,
    now,
    includePackAccessibilityFreshness,
  );
  const productionPacks = fixture.packs?.filter(({ artifactKind }) => artifactKind === "production") ?? [];
  if (productionPacks.length === 0) throw new Error("network edge evidence requires a production pack");
  if (productionPacks.some(({ sourceInventory: packSources }) => !Array.isArray(packSources))) {
    throw new TypeError("network edge evidence requires pack.sourceInventory");
  }
  validateRegisteredIncheonAccessibilityFixture(
    productionPacks,
    registeredIncheonAccessibility,
    now,
  );
  validateProductionIncheonTimetableFixture(productionPacks, incheonTimetableAdmission);
  for (const pack of productionPacks) {
    const expectedIncheonEdges = projectIncheonNetworkEdges(
      pack,
      incheonTopology.value,
      incheonAdmission,
    );
    validateProductionIncheonNetworkEdgeFixture(pack, expectedIncheonEdges);
    if ((pack.outOfStationTransferLinks ?? []).some(hasNetworkEdgeFixtureProvenance)) {
      throw new Error("production network edge fixture must not contain provenance");
    }
    materializeCapitalTopologySource(pack, candidateTopology, capitalAdmissions);
    applyCapitalNetworkEdgeEvidence(
      pack,
      candidateTopology,
      capitalTopologyCandidate.pinned.snapshotId,
      capitalAdmissions,
    );
    materializeIncheonNetworkEdges(pack, incheonTopology.value, incheonAdmission);
    applyItxNetworkEdgeEvidence(pack, itxAdmission);
    // The candidate fixture's persisted legacy row is never an admission input. The verified
    // #2135 canonical and #2649 station identities are materialized as independent v19 rows.
    pack.routeServiceArtifactEvidence = [];
    validatedItxStationCatalogEvidence.set(pack, itxAdmission.routeServiceArtifactEvidence);
    normalizeUnverifiedNetworkEdgeStates(pack);
  }
  const freshnessMillis = [
    Date.parse(topologyAdmission.freshUntil),
    Date.parse(incheonAdmission.freshUntil),
    Date.parse(itxAdmission.freshUntil),
    ...[...capitalAdmissions.values()].map(({ freshUntil }) => Date.parse(freshUntil)),
  ];
  if (includePackAccessibilityFreshness) {
    const admittedAccessibilityEvidence = new Map([[
      incheonAccessibilityAdmission.source.id,
      incheonAccessibilityAdmission,
    ]]);
    const kricEscalatorAdmission = await admittedKricEscalatorAccessibilityEvidence(
      sourceInventory.value,
      productionPacks,
      repositoryRoot,
      { ledgerFreshness: true },
    );
    if (kricEscalatorAdmission != null) {
      admittedAccessibilityEvidence.set(kricEscalatorAdmission.source.id, kricEscalatorAdmission);
    }
    freshnessMillis.push(Date.parse(productionAccessibilityFreshUntil(
      productionPacks,
      sourceInventory.value,
      buildSpec.sourceSnapshots,
      now,
      { admittedAccessibilityEvidence },
    )));
  }
  return new Date(Math.min(...freshnessMillis)).toISOString();
}

// KRIC 에스컬레이터(requiredForProductionPack=false)는 buildSpec.sourceSnapshots에 실리지 않으므로,
// 원장(LOCKED)과 freshness policy(P90D) 결속을 검증한 뒤 원장 만료 시각을 사용한다(prepare-nationwide-candidate-run.mjs:666과 동일).
async function resolveVerifiedKricEscalatorLedgerFreshness(kricEscalatorSource, evidence, repositoryRoot) {
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  const policyPath = path.join(repositoryRoot, "release/product-gates/datapack-freshness-sla.json");
  try {
    const [ledgerStat, policyStat] = await Promise.all([lstat(ledgerPath), lstat(policyPath)]);
    if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink()
      || !policyStat.isFile() || policyStat.isSymbolicLink()) {
      throw new Error("non-regular ledger or policy file");
    }
    const [ledgerBytes, policyBytes] = await Promise.all([readFile(ledgerPath), readFile(policyPath)]);
    const ledger = JSON.parse(ledgerBytes);
    const freshnessPolicy = JSON.parse(policyBytes);
    if (!Array.isArray(ledger) || !Array.isArray(freshnessPolicy?.sourceClasses)) {
      throw new Error("invalid ledger or freshness policy");
    }
    const matchingRows = ledger.filter((row) =>
      row?.sourceId === KRIC_ESCALATOR_SOURCE_ID && row?.snapshotId === evidence.snapshotId);
    if (matchingRows.length !== 1) throw new Error("ambiguous or missing ledger row");
    const [row] = matchingRows;
    if (row.snapshotStatus !== "LOCKED"
      || row.licenseStatus !== "PASS"
      || row.redistributionAllowed !== true
      || row.credentialRedacted !== true
      || row.retrievedAt !== evidence.capturedAt
      || row.contentSha256 !== evidence.contentSha256
      || row.schemaFingerprint !== evidence.schemaFingerprint
      || row.rawReceipt?.snapshotFileSha256 !== evidence.snapshotFileSha256
      || row.rawReceipt?.snapshotRawSha256 !== evidence.rawSha256
      || row.adminReviewRecordHash !== kricEscalatorSource.admissionEvidence?.adminReviewRecordHash) {
      throw new Error("ledger row binding mismatch");
    }
    const matchingClasses = freshnessPolicy.sourceClasses.filter((entry) =>
      Array.isArray(entry?.sourceIds) && entry.sourceIds.includes(KRIC_ESCALATOR_SOURCE_ID));
    if (matchingClasses.length !== 1 || typeof matchingClasses[0].basisField !== "string") {
      throw new Error("ambiguous or missing freshness sourceClass");
    }
    const [sourceClass] = matchingClasses;
    const expectedFreshnessExpiresAt = deriveFreshnessExpiresAt({
      policy: freshnessPolicy,
      sourceClassId: sourceClass.id,
      basisAt: row[sourceClass.basisField],
      providerValidUntil: row.providerValidUntil,
      evaluationAt: row.retrievedAt,
    });
    if (row.freshnessExpiresAt !== expectedFreshnessExpiresAt
      || !Number.isFinite(Date.parse(row.freshnessExpiresAt))
      || Date.parse(row.freshnessExpiresAt) < Date.parse(evidence.freshUntil)) {
      throw new Error("ledger freshness mismatch");
    }
    return row.freshnessExpiresAt;
  } catch {
    throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
  }
}

export async function admittedKricEscalatorAccessibilityEvidence(
  sourceInventory,
  productionPacks,
  repositoryRoot = root,
  { ledgerFreshness = false } = {},
) {
  const escalatorPacks = (productionPacks ?? []).filter((pack) => [
    ...(pack?.facilities ?? []),
    ...(pack?.stationFacilityEvidence ?? []),
    ...(pack?.networkEdges ?? []).filter(({ edgeType }) => ["ENTRY", "EXIT"].includes(edgeType)),
  ].some(({ sourceId }) => sourceId === KRIC_ESCALATOR_SOURCE_ID));
  if (escalatorPacks.length === 0) return null;
  const kricEscalatorSource = sourceInventory?.sources?.find(({ id }) => id === KRIC_ESCALATOR_SOURCE_ID);
  const evidence = kricEscalatorSource?.accessibilityAdmissionEvidence;
  if (evidence == null) return null;
  if (kricEscalatorSource.requiredForProductionPack !== false
    || kricEscalatorSource.productionUseAllowed !== true
    || kricEscalatorSource.capabilities?.facility?.productionUseAllowed !== true
    || kricEscalatorSource.license?.redistributionAllowed !== true
    || evidence.decision !== "APPROVED"
    || evidence.productionUseAllowed !== true
    || typeof evidence.snapshotId !== "string"
    || evidence.snapshotId.length === 0
    || evidence.snapshotPath !== `tools/datapack/sources/${evidence.snapshotId}.json`
    || typeof evidence.licenseEvidenceHash !== "string"
    || evidence.licenseEvidenceHash.length === 0
    || evidence.licenseEvidenceHash !== kricEscalatorSource.admissionEvidence?.licenseEvidenceHash) {
    throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
  }
  let snapshot;
  try {
    const { value: rawSnapshot } = await readPinnedBuildJson(
      { path: evidence.snapshotPath, sha256: evidence.snapshotFileSha256 },
      "kricEscalatorSource.accessibilityAdmissionEvidence",
      undefined,
      repositoryRoot,
    );
    snapshot = validateKricAccessibilitySnapshotIdentity(rawSnapshot);
  } catch {
    throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
  }
  if (snapshot.snapshotId !== evidence.snapshotId
    || snapshot.sourceId !== KRIC_ESCALATOR_SOURCE_ID
    || snapshot.rawSha256 !== evidence.rawSha256
    || snapshot.contentSha256 !== evidence.contentSha256
    || snapshot.capturedAt !== evidence.capturedAt
    || snapshot.observedAt !== evidence.observedAt
    || snapshot.freshUntil !== evidence.freshUntil
    || snapshot.schemaFingerprint !== evidence.schemaFingerprint
    || snapshot.absenceEvidenceMode !== evidence.absenceEvidenceMode
    || !Array.isArray(snapshot.queries)) {
    throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
  }
  const queries = snapshot.queries.filter(({ status }) => status !== "UNVERIFIED_EVIDENCE_BLOCKED");
  const evidenceHashes = new Set();
  for (const pack of escalatorPacks) {
    if (!Array.isArray(pack.stations) || !Array.isArray(pack.stationLines)) {
      throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
    }
    const stationNames = new Map(pack.stations.map(({ id, nameKo }) => [id, nameKo]));
    const stationContexts = kricStationContexts(snapshot, queries, pack.stationLines);
    for (const query of queries) {
      const stationName = stationNames.get(query.stationId);
      if (typeof stationName !== "string" || stationName.length === 0) {
        throw new Error(`production accessibility snapshot mismatch: ${KRIC_ESCALATOR_SOURCE_ID}`);
      }
      const observed = kricQueryFacilities({
        snapshot,
        query,
        stationName,
        stationContexts,
      });
      for (const row of observed.facilities) evidenceHashes.add(row.evidenceHash);
      for (const row of observed.statusEvidence) evidenceHashes.add(row.evidenceHash);
    }
  }
  const result = {
    source: kricEscalatorSource,
    snapshotId: evidence.snapshotId,
    freshUntil: evidence.freshUntil,
    evidenceHashes,
  };
  if (ledgerFreshness === true) {
    result.ledgerFreshnessExpiresAt = await resolveVerifiedKricEscalatorLedgerFreshness(
      kricEscalatorSource,
      evidence,
      repositoryRoot,
    );
  }
  return result;
}

export function validateCapitalTopologyReverification(
  evidence,
  topology,
  candidateTopology,
  admission,
  candidateSnapshotId,
  baselineSnapshotId,
) {
  const sourceSeparatedLineIds = CAPITAL_MAP_LINE_IDS.filter(
    (lineId) => !incheonTopologyLineIds.includes(lineId),
  );
  const candidateLineIds = new Set(candidateTopology.lines?.map(({ lineId }) => lineId) ?? []);
  const sourceSeparated = candidateLineIds.size === sourceSeparatedLineIds.length
    && sourceSeparatedLineIds.every((lineId) => candidateLineIds.has(lineId));
  const topologyLineIds = new Set(topology.lines?.map(({ lineId }) => lineId) ?? []);
  const sourceSeparatedBaseline = topologyLineIds.size === sourceSeparatedLineIds.length
    && sourceSeparatedLineIds.every((lineId) => topologyLineIds.has(lineId));
  const fullBaseline = topologyLineIds.size === CAPITAL_MAP_LINE_IDS.length
    && CAPITAL_MAP_LINE_IDS.every((lineId) => topologyLineIds.has(lineId));
  if (!sourceSeparated) {
    throw new Error("capital topology reverification identity is invalid");
  }
  if (sourceSeparated && !sourceSeparatedBaseline && !fullBaseline) {
    throw new Error("capital topology reverification baseline ownership is invalid");
  }
  const baselineTopology = sourceSeparated && fullBaseline
    ? projectCapitalTopologyOwnership(topology)
    : topology;
  assertExactKeys(
    evidence,
    ["schemaVersion", "artifactKind", "sourceIssue", "admissionIssue", "baseline", "candidate", "comparison"],
    "capital topology reverification evidence",
  );
  assertExactKeys(evidence.baseline, ["snapshotId", "contentSha256", "normalizedLineSetSha256"], "capital topology reverification baseline");
  assertExactKeys(
    evidence.candidate,
    ["capturedAt", "freshUntil", "contentSha256", "normalizedLineSetSha256", "lineCount", "totalEdgeCount", "lines"],
    "capital topology reverification candidate",
  );
  assertExactKeys(
    evidence.comparison,
    ["changedLineCount", "addedEdgeCount", "removedEdgeCount", "modifiedEdgeCount"],
    "capital topology reverification comparison",
  );
  if (evidence.schemaVersion !== 1
    || evidence.artifactKind !== "capital-topology-reverification-evidence"
    || evidence.sourceIssue !== 60
    || evidence.admissionIssue !== 2649
    || evidence.baseline.snapshotId !== baselineSnapshotId
    || evidence.baseline.contentSha256 !== baselineTopology.contentSha256
    || admission.snapshotId !== candidateSnapshotId
    || admission.contentSha256 !== candidateTopology.contentSha256
    || evidence.candidate.freshUntil !== admission.freshUntil
    || Object.values(evidence.comparison).some((count) => count !== 0)) {
    throw new Error("capital topology reverification identity is invalid");
  }
  if (!Array.isArray(evidence.candidate.lines)
    || evidence.candidate.lines.length !== candidateTopology.lines.length
    || evidence.candidate.lineCount !== candidateTopology.lineCount
    || evidence.candidate.totalEdgeCount !== candidateTopology.totalEdgeCount) {
    throw new Error("capital topology reverification coverage mismatch");
  }
  sha256HexString(evidence.baseline.normalizedLineSetSha256, "capital topology reverification baseline normalizedLineSetSha256");
  sha256HexString(evidence.candidate.contentSha256, "capital topology reverification candidate contentSha256");
  sha256HexString(evidence.candidate.normalizedLineSetSha256, "capital topology reverification candidate normalizedLineSetSha256");
  const evidenceCandidateLines = evidence.candidate.lines.map((line) => {
    const label = "capital topology reverification candidate line";
    assertExactKeys(line, ["lineId", "datasetId", "rawSha256", "contentSha256"], label);
    return {
      lineId: requiredString(line.lineId, `${label}.lineId`),
      contentSha256: sha256HexString(line.contentSha256, `${label}.contentSha256`),
      rawSha256: sha256HexString(line.rawSha256, `${label}.rawSha256`),
      datasetId: requiredString(line.datasetId, `${label}.datasetId`),
    };
  });
  const candidateLines = candidateTopology.lines.map(({
    lineId, datasetId, rawSha256, contentSha256,
  }) => ({ lineId, contentSha256, rawSha256, datasetId }));
  const candidateNormalized = sha256(Buffer.from(JSON.stringify(candidateLines
    .map(({ lineId, contentSha256 }) => ({ lineId, contentSha256 }))
    .sort((left, right) => compareStrings(left.lineId, right.lineId)))));
  const topologyNormalized = sha256(Buffer.from(JSON.stringify(baselineTopology.lines
    .map(({ lineId, contentSha256 }) => ({ lineId, contentSha256 }))
    .sort((left, right) => compareStrings(left.lineId, right.lineId)))));
  if (candidateNormalized !== evidence.candidate.normalizedLineSetSha256
    || topologyNormalized !== evidence.baseline.normalizedLineSetSha256
    || candidateNormalized !== topologyNormalized) {
    throw new Error("capital topology reverification normalized content mismatch");
  }
  if (candidateTopology.official !== true
    || candidateTopology.fixture !== false
    || candidateTopology.credentialRequired !== false
    || candidateTopology.credentialRedacted !== true
    || candidateTopology.license?.redistributionAllowed !== true
    || candidateTopology.contentSha256 !== evidence.candidate.contentSha256
    || candidateTopology.capturedAt !== evidence.candidate.capturedAt
    || candidateTopology.lines.some(({ capturedAt }) => capturedAt !== candidateTopology.capturedAt)
    || candidateTopology.freshUntil !== evidence.candidate.freshUntil
    || candidateTopology.lineCount !== evidence.candidate.lineCount
    || candidateTopology.totalEdgeCount !== evidence.candidate.totalEdgeCount
    || JSON.stringify(candidateTopology.topologyGaps) !== JSON.stringify(baselineTopology.topologyGaps)
    || JSON.stringify(candidateLines) !== JSON.stringify(evidenceCandidateLines)) {
    throw new Error("capital topology reverification candidate snapshot mismatch");
  }
  const capturedAt = Date.parse(requiredUtcDateString(
    evidence.candidate.capturedAt,
    "capital topology reverification candidate capturedAt",
  ));
  const freshUntil = Date.parse(requiredUtcDateString(
    evidence.candidate.freshUntil,
    "capital topology reverification candidate freshUntil",
  ));
  if (freshUntil - capturedAt !== topologySnapshotFreshnessMillis(capturedAt)
    || capturedAt > Date.parse(admission.reverifiedAt)
    || freshUntil <= Date.parse(admission.reverifiedAt)) {
    throw new Error("capital topology reverification freshness is invalid");
  }
}

export function projectedItxDirectionalPairs(stationSequences) {
  const directionalPairs = [];
  const pairHashes = new Map();
  for (const sequence of stationSequences ?? []) {
    for (let index = 0; index < (sequence.stops?.length ?? 0) - 1; index += 1) {
      const fromStationId = requiredString(sequence.stops[index].stationId, "ITX network edge from stationId");
      const toStationId = requiredString(sequence.stops[index + 1].stationId, "ITX network edge to stationId");
      const tuple = [fromStationId, toStationId, "ITX_CHEONGCHUN"];
      directionalPairs.push(tuple);
      const record = { fromStationId, toStationId, serviceClass: "ITX_CHEONGCHUN" };
      pairHashes.set(`${fromStationId}\0${toStationId}`, sha256(Buffer.from(canonicalJson(record))));
    }
  }
  const admittedPairs = [...new Map(directionalPairs.map((tuple) => [JSON.stringify(tuple), tuple])).values()]
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right), "en"));
  if (admittedPairs.length === 0 || pairHashes.size !== admittedPairs.length) {
    throw new Error("ITX network edge admission has no exact directional pairs");
  }
  const stationIds = [...new Set(admittedPairs.flatMap(([fromStationId, toStationId]) =>
    [fromStationId, toStationId]))].sort(compareStrings);
  return { admittedPairs, pairHashes, stationIds };
}

function nextDayMidnightKst(value) {
  if (!/^\d{8}$/u.test(value ?? "")) throw new Error("ITX current topology admission serviceDate must be YYYYMMDD");
  const date = new Date(Date.UTC(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)) - 1,
    Number(value.slice(6, 8)),
  ));
  const actual = `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;
  if (actual !== value) throw new Error("ITX current topology admission serviceDate is invalid");
  date.setUTCDate(date.getUTCDate() + 1);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}T00:00:00+09:00`;
}

export function validateItxCurrentTopologyAdmission(currentAdmission, {
  previousArtifactSha256,
  stationSequences,
  now = candidateBuildNow(),
  requireFresh = true,
}) {
  const keys = [
    "schemaVersion",
    "artifactKind",
    "artifactId",
    "serviceId",
    "sourceIssue",
    "status",
    "scheduleAdmissionStatus",
    "topologyMode",
    "serviceDate",
    "observedAt",
    "freshUntil",
    "collectionSha256",
    "previousArtifactSha256",
    "stationSetHash",
    "odMatrixHash",
    "operationEvidenceSha256",
    "stationSequenceSha256",
    "canonicalStationSetSha256",
    "observedPairSetSha256",
    "admittedPairSetSha256",
    "observedPairChange",
    "pairHashes",
    "reconstructionSummary",
    "credentialRedacted",
    "evidenceHash",
  ];
  assertExactKeys(currentAdmission, keys, "networkEdgeEvidence.itxCurrentTopologyAdmission");
  const { admittedPairs, pairHashes, stationIds } = projectedItxDirectionalPairs(stationSequences);
  const { evidenceHash, ...withoutEvidenceHash } = currentAdmission;
  const observedAt = requiredUtcDateString(
    currentAdmission.observedAt,
    "ITX current topology admission observedAt",
  );
  const freshUntil = requiredUtcDateString(
    currentAdmission.freshUntil,
    "ITX current topology admission freshUntil",
  );
  const expectedFreshUntil = nextDayMidnightKst(currentAdmission.serviceDate);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("ITX current topology admission validation time is invalid");
  }
  if (currentAdmission.schemaVersion !== 1
    || currentAdmission.artifactKind !== "itx-current-network-edge-admission"
    || currentAdmission.artifactId !== `itx-current-network-edge-admission-${currentAdmission.serviceDate}`
    || currentAdmission.serviceId !== "ITX_CHEONGCHUN"
    || currentAdmission.sourceIssue !== 2776
    || currentAdmission.status !== "ADMITTED"
    || currentAdmission.scheduleAdmissionStatus !== "MISSING"
    || currentAdmission.topologyMode !== "UNCHANGED_AUTO_STATION_SET"
    || !/^\d{8}$/u.test(currentAdmission.serviceDate ?? "")
    || currentAdmission.previousArtifactSha256
      !== sha256HexString(previousArtifactSha256, "ITX previous artifact sha256")
    || currentAdmission.credentialRedacted !== true
    || evidenceHash !== sha256(Buffer.from(JSON.stringify(withoutEvidenceHash)))
    || currentAdmission.canonicalStationSetSha256 !== sha256(Buffer.from(JSON.stringify(stationIds)))
    || currentAdmission.admittedPairSetSha256 !== sha256(Buffer.from(JSON.stringify(admittedPairs)))
    || JSON.stringify(currentAdmission.pairHashes)
      !== JSON.stringify(admittedPairs.map((tuple) => sha256(Buffer.from(JSON.stringify(tuple)))))) {
    throw new Error("ITX current topology admission identity mismatch");
  }
  if (freshUntil !== expectedFreshUntil) {
    throw new Error("ITX current topology admission freshUntil must equal serviceDate next-day midnight KST");
  }
  for (const [field, value] of Object.entries({
    collectionSha256: currentAdmission.collectionSha256,
    stationSetHash: currentAdmission.stationSetHash,
    odMatrixHash: currentAdmission.odMatrixHash,
    operationEvidenceSha256: currentAdmission.operationEvidenceSha256,
    stationSequenceSha256: currentAdmission.stationSequenceSha256,
    observedPairSetSha256: currentAdmission.observedPairSetSha256,
    evidenceHash,
  })) {
    sha256HexString(value, `ITX current topology admission ${field}`);
  }
  assertExactKeys(
    currentAdmission.observedPairChange,
    ["addedCount", "removedCount", "addedSha256", "removedSha256"],
    "ITX current topology admission observedPairChange",
  );
  requiredNonNegativeSafeInteger(
    currentAdmission.observedPairChange.addedCount,
    "ITX current topology admission addedCount",
  );
  requiredNonNegativeSafeInteger(
    currentAdmission.observedPairChange.removedCount,
    "ITX current topology admission removedCount",
  );
  sha256HexString(
    currentAdmission.observedPairChange.addedSha256,
    "ITX current topology admission addedSha256",
  );
  sha256HexString(
    currentAdmission.observedPairChange.removedSha256,
    "ITX current topology admission removedSha256",
  );
  assertExactKeys(
    currentAdmission.reconstructionSummary,
    ["trainCount", "stopCount", "conflictingTimestampCount", "missingPairCount", "duplicateOdCount"],
    "ITX current topology admission reconstructionSummary",
  );
  requiredPositiveSafeInteger(
    currentAdmission.reconstructionSummary.trainCount,
    "ITX current topology admission trainCount",
  );
  requiredPositiveSafeInteger(
    currentAdmission.reconstructionSummary.stopCount,
    "ITX current topology admission stopCount",
  );
  for (const field of ["conflictingTimestampCount", "missingPairCount", "duplicateOdCount"]) {
    if (requiredNonNegativeSafeInteger(
      currentAdmission.reconstructionSummary[field],
      `ITX current topology admission ${field}`,
    ) !== 0) {
      throw new Error(`ITX current topology admission ${field} must be zero`);
    }
  }
  if (Date.parse(observedAt) > now.getTime()) {
    throw new Error("ITX current topology admission is future-dated");
  }
  if (requireFresh && Date.parse(freshUntil) <= now.getTime()) {
    throw new Error("ITX current topology admission is stale");
  }
  return {
    sourceId: currentAdmission.artifactKind,
    sourceSnapshotId: currentAdmission.artifactId,
    evidenceHash,
    verifiedAt: observedAt,
    freshUntil,
    pairHashes,
  };
}

export async function admittedItxNetworkEdgeEvidence(
  contract,
  topologyAdmission,
  currentAdmission = null,
  repositoryRoot = root,
  now = candidateBuildNow(),
  requireFresh = true,
) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("ITX network edge validation time is invalid");
  }
  const reference = contract?.sourceTimetableArtifact;
  if (contract?.schemaVersion !== 2
    || contract.artifactKind !== "itx-cheongchun-coverage-contract"
    || contract.serviceId !== "ITX_CHEONGCHUN"
    || contract.coverageStates?.route_graph_topology !== "SUPPORTED"
    || !contract.allowedConsumerIssues?.includes("#2649")
    || reference?.schemaVersion !== 1
    || reference?.status !== "ADMITTED"
    || reference.admissionEligible !== true
    || !isCurrentItxPromotionMode(reference.promotion?.mode)
    || topologyAdmission?.evidence?.sourceArtifact?.sha256 !== reference?.sha256) {
    throw new Error("ITX network edge topology is not admitted for #2649");
  }
  validateCurrentItxApprovalIdentity(reference);
  // 게이트 승격이면 커밋된 영수증을 정책·원천 파일에서 다시 계산해 대조한다(구조 검사만으로 받지 않는다).
  verifyCurrentItxPromotion({ reference, repositoryRoot });
  if (contract.coverageStates?.schedule_timetable !== "MISSING"
    || contract.claimGate?.currentStatus !== "NO_GO"
    || contract.claimGate?.supportClaimAllowed !== false) {
    throw new Error("ITX network edge claim boundary is invalid");
  }
  const sourceBytes = await readFile(await resolveBuildInputPath(
    reference.artifactPath,
    "networkEdgeEvidence.itxCoverageContract.sourceTimetableArtifact.artifactPath",
    repositoryRoot,
  ));
  const completenessBytes = await readFile(await resolveBuildInputPath(
    reference.completenessEvidencePath,
    "networkEdgeEvidence.itxCoverageContract.sourceTimetableArtifact.completenessEvidencePath",
    repositoryRoot,
  ));
  if (sha256(sourceBytes) !== reference.sha256
    || sha256(completenessBytes) !== reference.completenessEvidenceSha256) {
    throw new Error("ITX network edge admission bytes mismatch");
  }
  const source = JSON.parse(sourceBytes);
  const completeness = JSON.parse(completenessBytes);
  const { evidenceHash: sourceEvidenceHash, ...sourceWithoutEvidenceHash } = source;
  const { evidenceHash: completenessEvidenceHash, ...completenessWithoutEvidenceHash } = completeness;
  if (source?.schemaVersion !== 1
    || source.artifactKind !== "itx-cheongchun-source-timetable"
    || source.artifactId !== reference.artifactId
    || source.serviceId !== "ITX_CHEONGCHUN"
    || source.validationStatus !== "SUPPORTED"
    || source.policyVersion !== reference.policyVersion
    || source.freshUntil !== reference.freshUntil
    || source.completenessEvidenceSha256 !== reference.completenessEvidenceSha256
    || sourceEvidenceHash !== sha256(Buffer.from(JSON.stringify(sourceWithoutEvidenceHash)))
    || completeness?.schemaVersion !== 2
    || completeness.artifactKind !== "korail-itx-cheongchun-completeness-evidence"
    || completeness.serviceId !== "ITX_CHEONGCHUN"
    || completeness.validationMode !== "ADMISSION"
    || completeness.validationStatus !== "SUPPORTED"
    || completeness.admissionStatus !== source.promotionStatus
    || completeness.materialization?.status !== "SUPPORTED"
    || completeness.observedAt !== source.observedAt
    || completeness.sourceTimetableArtifact?.status !== source.promotionStatus
    || !["SUPPORTED", "BOOTSTRAP_REVIEW_REQUIRED", "CHANGE_REVIEW_REQUIRED"]
      .includes(source.promotionStatus)
    || completeness.sourceTimetableArtifact?.artifactId !== reference.artifactId
    || completeness.sourceTimetableArtifact?.policyVersion !== source.policyVersion
    || completeness.sourceTimetableArtifact?.freshUntil !== reference.freshUntil
    || JSON.stringify(completeness.selectedServiceDates) !== JSON.stringify(source.selectedServiceDates)
    || !completeness.allowedConsumerIssues?.includes("#1400")
    || completeness.credentialRedacted !== true
    || completenessEvidenceHash !== sha256(Buffer.from(JSON.stringify(completenessWithoutEvidenceHash)))) {
    throw new Error("ITX network edge admission evidence mismatch");
  }
  try {
    const schemaSource = currentAdmission != null
      && source.stationCatalogPackIdentity == null
      && source.canonicalPackIdentity != null
      ? (() => {
          const normalized = structuredClone(source);
          delete normalized.canonicalPackIdentity;
          normalized.stationCatalogPackIdentity = topologyAdmission.stationCatalogPackIdentity;
          return normalized;
        })()
      : source;
    validateSourceCandidateSchema(schemaSource);
    const observedAt = new Date(source.observedAt);
    if (observedAt.getTime() > now.getTime()) throw new Error("future-dated ITX observation");
    validateItxServiceDates(source.selectedServiceDates, { now: observedAt });
    validateSourceFreshness(source, source.selectedServiceDates, observedAt);
  } catch (error) {
    throw new Error("ITX network edge admission evidence mismatch", { cause: error });
  }
  const inheritedStationCatalogPackIdentity = topologyAdmission.stationCatalogPackIdentity;
  const sourceStationCatalogPackIdentity = currentAdmission != null
    && source.stationCatalogPackIdentity == null
    ? inheritedStationCatalogPackIdentity
    : requiredStationCatalogPackIdentity(
        source.stationCatalogPackIdentity,
        "ITX network edge source.stationCatalogPackIdentity",
      );
  const completenessAdmission = contract?.officialEvidence?.korailCompletenessAdmission;
  const contractStationCatalogPackIdentity = currentAdmission != null
    && completenessAdmission?.stationCatalogPackIdentity == null
    ? inheritedStationCatalogPackIdentity
    : requiredStationCatalogPackIdentity(
        completenessAdmission?.stationCatalogPackIdentity,
        "ITX coverage contract stationCatalogPackIdentity",
      );
  const contractTopologyInputPackIdentity = currentAdmission != null
    && completenessAdmission?.topologyInputPackIdentity == null
    ? topologyAdmission.topologyInputPackIdentity
    : requiredTopologyInputPackIdentity(
        completenessAdmission?.topologyInputPackIdentity,
        "ITX coverage contract topologyInputPackIdentity",
      );
  const topologyEvidenceInputPackIdentity = topologyAdmission.topologyInputPackIdentity;
  const topologyInputMatches = sameTopologyInputPackIdentity(
    contractTopologyInputPackIdentity,
    topologyEvidenceInputPackIdentity,
  );
  if (!topologyInputMatches) {
    throw new Error("ITX topology input pack identity does not match coverage contract admission");
  }
  if (Object.hasOwn(completeness, "canonicalPackIdentity")
    || Object.hasOwn(completeness, "readmissions")) {
    throw new Error("ITX completeness legacy admission identity is forbidden");
  }
  const completenessStationCatalogPackIdentity = currentAdmission != null
    && completeness.stationCatalogPackIdentity == null
    ? inheritedStationCatalogPackIdentity
    : requiredStationCatalogPackIdentity(
        completeness.stationCatalogPackIdentity,
        "ITX completeness stationCatalogPackIdentity",
      );
  if (!sameStationCatalogPackIdentity(
    topologyAdmission.stationCatalogPackIdentity,
    sourceStationCatalogPackIdentity,
  ) || !sameStationCatalogPackIdentity(
    contractStationCatalogPackIdentity,
    sourceStationCatalogPackIdentity,
  ) || !sameStationCatalogPackIdentity(
    completenessStationCatalogPackIdentity,
    sourceStationCatalogPackIdentity,
  )) {
    throw new Error("ITX topology, source, completeness, and contract station catalog identities must match exactly");
  }
  const observedAt = requiredUtcDateString(source.observedAt, "ITX network edge source observedAt");
  const freshUntil = requiredUtcDateString(source.freshUntil, "ITX network edge source freshUntil");
  if (requireFresh && currentAdmission == null && Date.parse(freshUntil) <= now.getTime()) {
    throw new Error("ITX network edge admission is stale");
  }
  const legacyProjection = projectedItxDirectionalPairs(source.stationSequences);
  const topology = topologyAdmission.evidence.topology;
  if (topology.edgeCount !== legacyProjection.pairHashes.size
    || JSON.stringify(topology.directions) !== JSON.stringify(["up", "down"])
    || topology.connectedComponentCount !== 1
    || topology.isolatedServedStationCount !== 0
    || topology.durationSecondsEmbedded !== false
    || topology.fareEmbedded !== false
    || !/^[a-f0-9]{64}$/.test(topology.sha256 ?? "")) {
    throw new Error("ITX topology evidence projection does not match admitted directional pairs");
  }
  const currentProjection = currentAdmission == null
    ? {
        sourceId: source.artifactKind,
        sourceSnapshotId: source.artifactId,
        evidenceHash: sourceEvidenceHash,
        verifiedAt: observedAt,
        freshUntil,
        pairHashes: legacyProjection.pairHashes,
      }
    : validateItxCurrentTopologyAdmission(currentAdmission, {
        previousArtifactSha256: reference.sha256,
        stationSequences: source.stationSequences,
        now,
        requireFresh,
      });
  return {
    ...currentProjection,
    routeServiceArtifactEvidence: {
      artifactEvidence: {
        serviceClass: "ITX_CHEONGCHUN",
        timetableArtifactId: source.artifactId,
        timetableArtifactSha256: sha256(sourceBytes),
        canonicalPackId: contractTopologyInputPackIdentity.id,
        canonicalPackSha256: contractTopologyInputPackIdentity.sha256,
        canonicalPackSqliteSha256: contractTopologyInputPackIdentity.sqliteSha256,
        admissionStatus: "ADMITTED",
        admissionEligible: true,
        freshUntil: currentProjection.freshUntil,
        sourceIssue: 2135,
      },
      stationCatalogEvidence: {
        serviceClass: "ITX_CHEONGCHUN",
        stationCatalogArtifactKind: sourceStationCatalogPackIdentity.artifactKind,
        stationCatalogManifestVersion: sourceStationCatalogPackIdentity.manifestVersion,
        stationCatalogPackId: sourceStationCatalogPackIdentity.catalogPackId,
        stationCatalogStationSetSha256: sourceStationCatalogPackIdentity.stationSetSha256,
        stationCatalogPayloadSha256: sourceStationCatalogPackIdentity.payloadSha256,
        stationCatalogManifestSha256: sourceStationCatalogPackIdentity.manifestSha256,
        admissionStatus: "ADMITTED",
        admissionEligible: true,
        freshUntil: currentProjection.freshUntil,
        sourceIssue: 2649,
      },
    },
  };
}

function validateCurrentItxApprovalIdentity(reference) {
  if (!hasCurrentItxPromotionIdentity(reference)) {
    throw new Error("ITX network edge approval identity is invalid");
  }
}

function applyItxNetworkEdgeEvidence(pack, admission) {
  const edges = (pack.networkEdges ?? []).filter(({ serviceClass }) => serviceClass === "ITX_CHEONGCHUN");
  if (edges.length !== admission.pairHashes.size) throw new Error("ITX network edge fixture projection is partial");
  const projectedPairIds = new Set();
  const lineIds = [...new Set(edges.flatMap(({ fromNodeId, toNodeId }) =>
    [fromNodeId, toNodeId].map((nodeId) => String(nodeId).split(":")[1])))].sort(compareStrings);
  const lineIdSet = new Set(lineIds);
  const source = {
    id: admission.sourceId,
    owner: "국토교통부·한국철도공사",
    url: "https://www.data.go.kr/",
    license: "공공데이터포털 이용허락범위 제한 없음",
    licenseStatus: "redistributable",
    redistributionAllowed: true,
    updateFrequency: "weekly-snapshot",
    updatedAt: admission.verifiedAt,
    fields: ["network_edges"],
    coverageScope: {
      regionIds: ["capital"],
      operatorIds: [...new Set((pack.lines ?? [])
        .filter(({ id }) => lineIdSet.has(id))
        .map(({ operatorId }) => operatorId))].sort(compareStrings),
      lineIds,
      sourceDomains: ["route_graph_topology"],
    },
  };
  const existing = pack.sourceInventory.find(({ id }) => id === source.id);
  if (existing == null) pack.sourceInventory.push(source);
  else if (JSON.stringify(existing) !== JSON.stringify(source)) {
    throw new Error("ITX network edge pack source inventory mismatch");
  }
  for (const edge of edges) {
    const fromStationId = requiredString(edge.fromNodeId, "ITX network edge fromNodeId").split(":")[0];
    const toStationId = requiredString(edge.toNodeId, "ITX network edge toNodeId").split(":")[0];
    const pairId = `${fromStationId}\0${toStationId}`;
    if (projectedPairIds.has(pairId)) {
      throw new Error("ITX network edge fixture projection must contain each admitted directional pair exactly once");
    }
    projectedPairIds.add(pairId);
    const providerRecordHash = admission.pairHashes.get(pairId);
    if (providerRecordHash == null) throw new Error(`ITX network edge fixture projection mismatch: ${edge.id}`);
    Object.assign(edge, {
      sourceId: admission.sourceId,
      sourceSnapshotId: admission.sourceSnapshotId,
      providerRecordHash,
      provenanceKind: "OFFICIAL_SOURCE",
      verificationStatus: "VERIFIED",
      lastVerifiedAt: admission.verifiedAt,
      evidenceHash: admission.evidenceHash,
      fieldProvenance: {
        ...edge.fieldProvenance,
        duration_seconds: { derivationKind: "GENERATED" },
        distance_meters: { derivationKind: "GENERATED" },
      },
    });
  }
}

export async function validateTrackedItxTopologyEvidence(buildSpec, fixture, repositoryRoot = root) {
  if (fixture.packs?.some((pack) => (pack.transitTrips ?? [])
    .some(({ serviceClass }) => serviceClass === "ITX_CHEONGCHUN"))) {
    throw new Error("production ITX timetable rows require explicit admission");
  }
  const packs = fixture.packs?.filter((pack) => [
    ...(pack.transitTrips ?? []),
    ...(pack.networkEdges ?? []),
  ].some(({ serviceClass }) => serviceClass === "ITX_CHEONGCHUN")) ?? [];
  if (packs.length === 0) return null;
  const evidencePath = await resolveBuildInputPath(
    buildSpec.itxTopologyEvidencePath,
    "buildSpec.itxTopologyEvidencePath",
    repositoryRoot,
  );
  const evidenceBytes = await readFile(evidencePath);
  if (sha256HexString(buildSpec.itxTopologyEvidenceSha256, "buildSpec.itxTopologyEvidenceSha256")
    !== sha256(evidenceBytes)) {
    throw new Error("buildSpec.itxTopologyEvidenceSha256 must match tracked evidence bytes");
  }
  const evidence = JSON.parse(evidenceBytes);
  if (Object.hasOwn(evidence, "migration") || Object.hasOwn(evidence, "routeServiceEvidence")) {
    throw new Error("ITX topology migration evidence is forbidden by the current-only datapack contract");
  }
  assertExactKeys(evidence, [
    "schemaVersion", "artifactKind", "serviceId", "sourceIssue", "stationCatalogPackIdentity",
    "sourceArtifact", "topology", "pack",
  ], "ITX topology evidence");
  if (evidence?.artifactKind !== "itx-cheongchun-mobile-topology-evidence"
    || evidence.serviceId !== "ITX_CHEONGCHUN"
    || evidence.sourceIssue !== 2135) {
    throw new Error("buildSpec ITX topology evidence must be the #2135 admission artifact");
  }
  const sourceArtifact = evidence.sourceArtifact;
  if (!sourceArtifact || typeof sourceArtifact !== "object" || Array.isArray(sourceArtifact)) {
    throw new Error("ITX topology evidence must contain its source artifact");
  }
  assertExactKeys(sourceArtifact, [
    "id", "sha256", "completenessEvidenceSha256", "freshUntil", "stationCatalogPackIdentity",
  ], "ITX topology evidence.sourceArtifact");
  requiredString(sourceArtifact.id, "ITX topology evidence.sourceArtifact.id");
  sha256HexString(sourceArtifact.sha256, "ITX topology evidence.sourceArtifact.sha256");
  sha256HexString(
    sourceArtifact.completenessEvidenceSha256,
    "ITX topology evidence.sourceArtifact.completenessEvidenceSha256",
  );
  requiredUtcDateString(sourceArtifact.freshUntil, "ITX topology evidence.sourceArtifact.freshUntil");
  assertExactKeys(evidence.topology, [
    "stationMembershipCount", "servedStationCount", "edgeCount", "directions",
    "connectedComponentCount", "isolatedServedStationCount", "sha256",
    "durationSecondsEmbedded", "fareEmbedded",
  ], "ITX topology evidence.topology");
  assertExactKeys(evidence.pack, [
    "id", "inputSha256", "inputSqliteSha256", "inputByteSize", "outputSha256",
    "outputSqliteSha256", "byteSize", "byteSizeDelta",
  ], "ITX topology evidence.pack");
  const stationCatalogPackIdentity = requiredStationCatalogPackIdentity(
    evidence.stationCatalogPackIdentity,
    "ITX topology evidence.stationCatalogPackIdentity",
  );
  if (!sameStationCatalogPackIdentity(
    stationCatalogPackIdentity,
    requiredStationCatalogPackIdentity(
      sourceArtifact.stationCatalogPackIdentity,
      "ITX topology evidence.sourceArtifact.stationCatalogPackIdentity",
    ),
  )) {
    throw new Error("ITX topology evidence station catalog identity mismatch");
  }
  const topologyInputPackIdentity = requiredTopologyInputPackIdentity({
    id: evidence.pack.id, sha256: evidence.pack.inputSha256,
    sqliteSha256: evidence.pack.inputSqliteSha256, byteSize: evidence.pack.inputByteSize,
  }, "ITX topology evidence input pack identity");
  for (const pack of packs) {
    const edges = (pack.networkEdges ?? [])
      .filter(({ serviceClass }) => serviceClass === "ITX_CHEONGCHUN")
      .map((row) => ({
        id: row.id,
        from_node_id: row.fromNodeId,
        to_node_id: row.toNodeId,
        duration_seconds: row.durationSeconds,
        distance_meters: row.distanceMeters,
        edge_type: row.edgeType,
        service_pattern: row.servicePattern,
        service_class: row.serviceClass,
      }))
      .sort((left, right) => codepointCompare(left.id, right.id));
    if (edges.length === 0) throw new Error("ITX topology evidence has no ITX_CHEONGCHUN edges");
  }
  const pack = evidence.pack;
  if (pack.id !== "capital"
    || !/^[a-f0-9]{64}$/.test(pack.inputSha256 ?? "")
    || !/^[a-f0-9]{64}$/.test(pack.inputSqliteSha256 ?? "")
    || !Number.isSafeInteger(pack.inputByteSize) || pack.inputByteSize <= 0
    || !/^[a-f0-9]{64}$/.test(pack.outputSha256 ?? "")
    || !/^[a-f0-9]{64}$/.test(pack.outputSqliteSha256 ?? "")
    || !Number.isSafeInteger(pack.byteSize) || pack.byteSize <= 0
    || !Number.isSafeInteger(pack.byteSizeDelta)
    || pack.byteSizeDelta !== pack.byteSize - pack.inputByteSize) {
    throw new Error("ITX topology evidence pack identity is invalid");
  }
  return {
    evidence,
    stationCatalogPackIdentity,
    topologyInputPackIdentity,
  };
}

function requiredTopologyInputPackIdentity(identity, label) {
  assertExactKeys(identity, ["id", "sha256", "sqliteSha256", "byteSize"], label);
  return {
    id: requiredString(identity.id, `${label}.id`),
    sha256: sha256HexString(identity.sha256, `${label}.sha256`),
    sqliteSha256: sha256HexString(identity.sqliteSha256, `${label}.sqliteSha256`),
    byteSize: requiredPositiveSafeInteger(identity.byteSize, `${label}.byteSize`),
  };
}

function sameTopologyInputPackIdentity(left, right) {
  return left.id === right.id
    && left.sha256 === right.sha256
    && left.sqliteSha256 === right.sqliteSha256
    && left.byteSize === right.byteSize;
}

function requiredStationCatalogPackIdentity(identity, label) {
  assertExactKeys(identity, stationCatalogPackIdentityKeys, label);
  if (identity.artifactKind !== "station-catalog-pack" || identity.manifestVersion !== 1) {
    throw new Error(`${label} must identify a station-catalog-pack manifest v1`);
  }
  return {
    artifactKind: identity.artifactKind,
    manifestVersion: identity.manifestVersion,
    catalogPackId: requiredString(identity.catalogPackId, `${label}.catalogPackId`),
    stationSetSha256: sha256HexString(identity.stationSetSha256, `${label}.stationSetSha256`),
    payloadSha256: sha256HexString(identity.payloadSha256, `${label}.payloadSha256`),
    manifestSha256: sha256HexString(identity.manifestSha256, `${label}.manifestSha256`),
  };
}

function sameStationCatalogPackIdentity(left, right) {
  return stationCatalogPackIdentityKeys.every((key) => left?.[key] === right?.[key]);
}

function validateOfficialOdFareEvidence(evidence, fixture, admissions, admissionBytes) {
  const allCandidateQuotes = fixture?.packs?.flatMap((pack) => pack.officialOdFareQuotes ?? []) ?? [];
  const candidateQuotes = evidence == null
    ? allCandidateQuotes
    : allCandidateQuotes.filter((quote) => quote.sourceId === evidence.sourceId);
  if (evidence == null && candidateQuotes.length === 0) return null;
  const label = "officialOdFareEvidence";
  const keys = ["sourceId", "snapshotId", "evidenceHash", "admissionHash", "quoteSetHash", "mappingLedgerHash", "quotes"];
  assertExactKeys(evidence, keys, label);
  const admission = admissions.get(requiredString(evidence.sourceId, `${label}.sourceId`));
  if (admission?.decision !== "APPROVED") throw new Error(`${label} requires an approved admission`);
  if (requiredString(evidence.snapshotId, `${label}.snapshotId`) !== admission.snapshotId) {
    throw new Error(`${label}.snapshotId must match admission`);
  }
  if (sha256HexString(evidence.evidenceHash, `${label}.evidenceHash`) !== admission.evidenceHash) {
    throw new Error(`${label}.evidenceHash must match admission`);
  }
  if (sha256HexString(evidence.admissionHash, `${label}.admissionHash`) !== sha256(admissionBytes)) {
    throw new Error(`${label}.admissionHash must match tracked admission bytes`);
  }
  if (sha256HexString(evidence.quoteSetHash, `${label}.quoteSetHash`) !== admission.quoteSetHash) {
    throw new Error(`${label}.quoteSetHash must match admission`);
  }
  if (sha256HexString(evidence.mappingLedgerHash, `${label}.mappingLedgerHash`) !== admission.fareStationLineMappingLedgerHash) {
    throw new Error(`${label}.mappingLedgerHash must match admission`);
  }
  if (!Array.isArray(evidence.quotes) || evidence.quotes.length !== admission.quoteCount) {
    throw new Error(`${label}.quotes count must match admission`);
  }
  for (const quote of evidence.quotes) officialOdFareQuoteValues(quote, admission);
  if (officialOdFareQuoteSetHash(evidence.quotes) !== admission.quoteSetHash) {
    throw new Error(`${label}.quotes must match admission quote set`);
  }
  if (officialOdFareQuoteSetHash(candidateQuotes) !== officialOdFareQuoteSetHash(evidence.quotes)) {
    throw new Error(`${label}.quotes must match candidate fixture quote set`);
  }
  return evidence;
}

function requiredSourceSnapshotRawObjectUri(snapshot, label) {
  const isRawSnapshotAdmission = Array.isArray(snapshot.admissionRecordSha256s)
    && snapshot.admissionRecordSha256s.length > 0
    && snapshot.admissionRecordSha256s.every((record) => record?.kind === "rawSnapshotAdmission");
  if (isRawSnapshotAdmission && typeof snapshot.rawObjectUri === "string" && snapshot.rawObjectUri.startsWith("tools/datapack/sources/")) {
    return requiredObjectKey(snapshot.rawObjectUri, label);
  }
  return requiredCredentialFreeObjectUri(snapshot.rawObjectUri, label);
}

function requiredSourceSnapshots(value, label, now = candidateBuildNow()) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError(`${label} validation time is invalid`);
  }
  return value.map((snapshot, index) => {
    const prefix = `${label}[${index}]`;
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new Error(`${prefix} must be an object`);
    }
    const normalized = {
      snapshotId: requiredString(snapshot.snapshotId, `${prefix}.snapshotId`),
      sourceId: requiredString(snapshot.sourceId, `${prefix}.sourceId`),
      rawObjectUri: requiredSourceSnapshotRawObjectUri(snapshot, `${prefix}.rawObjectUri`),
      rawSha256: sha256HexString(snapshot.rawSha256, `${prefix}.rawSha256`),
      redactedRequestFingerprint: sha256HexString(
        snapshot.redactedRequestFingerprint,
        `${prefix}.redactedRequestFingerprint`,
      ),
      schemaFingerprint: sha256HexString(snapshot.schemaFingerprint, `${prefix}.schemaFingerprint`),
      licenseStatus: requiredString(snapshot.licenseStatus, `${prefix}.licenseStatus`),
      redistributionAllowed: snapshot.redistributionAllowed,
      snapshotStatus: requiredString(snapshot.snapshotStatus, `${prefix}.snapshotStatus`),
      credentialRedacted: snapshot.credentialRedacted,
      freshnessExpiresAt: requiredUtcDateString(snapshot.freshnessExpiresAt, `${prefix}.freshnessExpiresAt`),
    };
    if (snapshot.rawRetentionExpiresAt) {
      normalized.rawRetentionExpiresAt = requiredUtcDateString(
        snapshot.rawRetentionExpiresAt,
        `${prefix}.rawRetentionExpiresAt`,
      );
    }
    if (snapshot.governancePolicyVersion) {
      normalized.governancePolicyVersion = requiredString(
        snapshot.governancePolicyVersion,
        `${prefix}.governancePolicyVersion`,
      );
    }
    if (snapshot.governancePolicySha256) {
      normalized.governancePolicySha256 = sha256HexString(
        snapshot.governancePolicySha256,
        `${prefix}.governancePolicySha256`,
      );
    }
    const hasGeneric = Object.hasOwn(snapshot, "adminReviewRecordHash");
    const hasNative = Object.hasOwn(snapshot, "admissionRecordSha256s");
    if (hasGeneric === hasNative) {
      throw new Error(`${prefix} must contain exactly one admission projection`);
    }
    if (hasGeneric) {
      normalized.adminReviewRecordHash = sha256HexString(snapshot.adminReviewRecordHash, `${prefix}.adminReviewRecordHash`);
    } else if (!Array.isArray(snapshot.admissionRecordSha256s) || snapshot.admissionRecordSha256s.length === 0
      || snapshot.admissionRecordSha256s.some((record) => !NATIVE_ADMISSION_KINDS.includes(record?.kind)
        || !/^[a-f0-9]{64}$/.test(record.sha256 ?? ""))) {
      throw new Error(`${prefix}.admissionRecordSha256s is invalid`);
    } else {
      normalized.admissionRecordSha256s = structuredClone(snapshot.admissionRecordSha256s);
    }
    if (normalized.licenseStatus !== "PASS") {
      throw new Error(`${prefix}.licenseStatus must be PASS`);
    }
    if (snapshot.redistributionAllowed !== true) {
      throw new Error(`${prefix}.redistributionAllowed must be true`);
    }
    if (!sourceSnapshotStatuses.has(normalized.snapshotStatus)) {
      throw new Error(`${prefix}.snapshotStatus must be LOCKED`);
    }
    if (snapshot.credentialRedacted !== true) {
      throw new Error(`${prefix}.credentialRedacted must be true`);
    }
    if (Date.parse(normalized.freshnessExpiresAt) <= now.getTime()) {
      throw new Error(`${prefix}.freshnessExpiresAt must be in the future`);
    }
    return normalized;
  });
}

function assertSourceSnapshotSet(sourceSnapshotIds, sourceSnapshots) {
  const ids = requiredStringArray(sourceSnapshotIds, "buildSpec.sourceSnapshotIds")
    .sort((left, right) => codepointCompare(left, right));
  const snapshotIds = sourceSnapshots
    .map((snapshot) => snapshot.snapshotId)
    .sort((left, right) => codepointCompare(left, right));
  if (JSON.stringify(ids) !== JSON.stringify(snapshotIds)) {
    throw new Error("buildSpec.sourceSnapshotIds must match buildSpec.sourceSnapshots[].snapshotId");
  }
}

async function resolveBuildInputPath(value, label, repositoryRoot = root) {
  const resolved = path.resolve(repositoryRoot, requiredString(value, label));
  const canonicalPath = await realpath(resolved);
  if (!(await isWithinAllowedBuildInputRoot(canonicalPath, repositoryRoot))) {
    throw new Error(`${label} must stay inside repository or temp directory`);
  }
  return canonicalPath;
}

async function isWithinAllowedBuildInputRoot(resolvedPath, repositoryRoot = root) {
  const allowedRoots = await allowedBuildInputRoots(repositoryRoot);
  return allowedRoots.some((allowedRoot) => {
    const relative = path.relative(allowedRoot, resolvedPath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}

async function allowedBuildInputRoots(repositoryRoot = root) {
  const candidateRoots = [repositoryRoot, tmpdir(), process.env.RUNNER_TEMP]
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .map((value) => path.resolve(value));
  const canonicalRoots = [];
  for (const candidateRoot of candidateRoots) {
    try {
      canonicalRoots.push(await realpath(candidateRoot));
    } catch {
      // Optional CI temp roots may be absent in local runs.
    }
  }
  return canonicalRoots;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
