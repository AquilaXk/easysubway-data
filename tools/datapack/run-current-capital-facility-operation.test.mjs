import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  buildCurrentCapitalFacilityCollectionPlan,
  canonicalCurrentCapitalFacilityCollectionPlanJson,
  selectCurrentKricRouteRostersPath,
} from "./build-current-capital-facility-collection-plan.mjs";
import { KRIC_ACCESSIBILITY_OPERATIONS, writeKricStandardAccessibilityObservation } from "./collect-kric-accessibility-snapshots.mjs";
import { publishKricAccessibilityRawArtifact } from "./publish-kric-accessibility-raw.mjs";
import { REFRESH_STAGES } from "../ci/refresh-stage-contracts.mjs";
import { buildSnapshotDiff, validateLineage } from "./source-snapshot-policy.mjs";
import { deriveFreshnessExpiresAt } from "./freshness-policy.mjs";
import { deriveRawRetentionExpiresAt } from "./source-governance-policy.mjs";
import { collectCurrentCapitalFacilityOperation, durableCreateBytes, main, parseArgs, prepareCurrentCapitalFacilityOperation, recoverPublishedCurrentCapitalFacilityOperation, syncWrite } from "./run-current-capital-facility-operation.mjs";
const STANDARD_SOURCE_ID = "kric-station-convenience-standard";
const ESCALATOR_SOURCE_ID = "kric-station-escalator-detailed";
import { CURRENT_CAPITAL_BASE_SOURCE_IDS, selectedSourceHeadAt } from "./test-fixtures/selected-source-head-clock.mjs";

const REPOSITORY_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const CURRENT_ROUTE_ROSTERS_PATH = await selectCurrentKricRouteRostersPath({ repositoryRoot: REPOSITORY_ROOT });
const CURRENT_SOURCE_HEAD_AT = await selectedSourceHeadAt(path.join(REPOSITORY_ROOT, "tools/datapack"));
const NOW = new Date(CURRENT_SOURCE_HEAD_AT + 120_000);
const OCI_ENV = Object.freeze({ EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL: "https://objectstorage.ap-seoul-1.oraclecloud.com/p/redacted/n/axvym6vk8g7i/b/easysubway-datapacks/o" });
process.env.EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL = OCI_ENV.EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL;
const EXACT_MAIN = "e8c391ffd051fa2ccd7a275a7865aa65b94f6523";
const EXACT_FACILITY_HEAD = "f".repeat(40);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const jsonSha = (value) => sha(Buffer.from(JSON.stringify(value)));
const FIXTURE_INPUTS = [
  "tools/datapack/release/candidate-build-spec.json", "tools/datapack/release/release-request.json",
  "tools/datapack/release/hash-evidence.json",
  "tools/datapack/release/source-snapshots.json", "tools/datapack/release/capital-production-canonical-pack.json",
  "tools/datapack/source-inventory.json", "tools/datapack/source-governance-policy.json",
  "release/product-gates/datapack-freshness-sla.json", "tools/datapack/nationwide-coverage-targets.json",
  "tools/datapack/reports/nationwide-coverage-tally.json",
  "release/product-gates/production-datapack-scope.json",
  "tools/datapack/sources/kric-provider-code-catalog-20260228.json",
  "tools/datapack/release/kric-station-escalator-detailed-review-admission.json",
  CURRENT_ROUTE_ROSTERS_PATH,
];
function exactMainExec(file, args) {
  if (file !== "git") throw new Error(`unexpected command: ${file}`);
  if (args[0] === "status") return { stdout: "" };
  return { stdout: `${EXACT_MAIN}\n` };
}


function nextSnapshot(plan, observationFreshUntil) {
  const operation = KRIC_ACCESSIBILITY_OPERATIONS.find(({ sourceId }) => sourceId === "kric-station-convenience-standard");
  const capturedAt = new Date(CURRENT_SOURCE_HEAD_AT + 60_000).toISOString();
  const freshUntil = observationFreshUntil ?? new Date(Date.parse(capturedAt) + 24 * 60 * 60 * 1_000).toISOString();
  assert.ok(Date.parse(freshUntil) > Date.parse(capturedAt));
  const mappings = [...plan.stationLineProviderMappings].sort((left, right) => {
    const identity = (mapping) => [mapping.providerOperatorId, mapping.providerLineId, mapping.providerStationId, mapping.stationId, mapping.lineId].join("\0");
    return identity(left) < identity(right) ? -1 : identity(left) > identity(right) ? 1 : 0;
  });
  const queries = mappings.map((mapping) => ({
    stationId: mapping.stationId, lineId: mapping.lineId, railOprIsttCd: mapping.providerOperatorId,
    lnCd: mapping.providerLineId, stinCd: mapping.providerStationId,
    canonicalMappings: [{ artifactId: "bundled-capital", stationId: mapping.stationId, lineId: mapping.lineId }],
    status: "ABSENT_EXPLICIT_ZERO",
    rawResponseSha256: sha(Buffer.from(JSON.stringify({ header: { resultCode: "00" }, body: [] }))),
    providerRecordHash: jsonSha([]), rows: [],
  }));
  const contentSha256 = jsonSha(queries.map(({ rawResponseSha256: _ignored, ...query }) => query));
  const rawSha256 = jsonSha(queries.map(({ stationId, lineId, railOprIsttCd, lnCd, stinCd, rawResponseSha256 }) => ({ stationId, lineId, railOprIsttCd, lnCd, stinCd, rawResponseSha256 })));
  return {
    schemaVersion: 1, artifactKind: "kric-accessibility-snapshot", sourceId: operation.sourceId,
    snapshotId: `kric-station-convenience-standard-${capturedAt.replaceAll(/[-:.]/g, "")}`, capturedAt, observedAt: capturedAt,
    freshUntil, credentialRedacted: true,
    providerResultCode: "00", schemaStatus: "PASS", absenceEvidenceMode: "EXHAUSTIVE_LIST",
    queryCount: queries.length, rowCount: 0, rawSha256, contentSha256,
    schemaFingerprint: jsonSha([...operation.responseFields].sort()),
    redactedRequestFingerprint: jsonSha({ endpoint: operation.endpoint, tuples: queries.map(({ railOprIsttCd, lnCd, stinCd }) => ({ railOprIsttCd, lnCd, stinCd })) }), queries,
  };
}

function observationFor(snapshot) {
  const responses = snapshot.queries.map(({ railOprIsttCd, lnCd, stinCd, rawResponseSha256 }) => {
    const bytes = Buffer.from(JSON.stringify({ header: { resultCode: "00" }, body: [] }));
    return { railOprIsttCd, lnCd, stinCd, providerResultCode: "00", rawResponseSha256, byteSize: bytes.length, bodyBase64: bytes.toString("base64") };
  });
  return { snapshot, rawArtifact: { schemaVersion: 1, artifactKind: "kric-accessibility-raw-collection", sourceId: snapshot.sourceId, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt, snapshotRawSha256: snapshot.rawSha256, credentialRedacted: true, requestCount: responses.length, inventorySha256: jsonSha(responses.map(({ bodyBase64: _ignored, ...response }) => response)), responses } };
}

function terminalObservationFor(plan) {
  const snapshot = nextSnapshot(plan);
  const query = snapshot.queries.find(({ stationId, lineId, railOprIsttCd, lnCd, stinCd }) => (
    stationId === "station-b35616704ce3" && lineId === "seoul-2" && railOprIsttCd === "S1" && lnCd === "2" && stinCd === "234-4"
  ));
  assert.ok(query);
  for (const normal of snapshot.queries) {
    normal.providerResultCode = "00";
    normal.terminalPolicy = null;
  }
  const bytes = Buffer.from(JSON.stringify({ header: { resultCode: "03" }, body: [] }));
  Object.assign(query, { providerResultCode: "03", status: "UNVERIFIED_EVIDENCE_BLOCKED", terminalPolicy: "EXACT_TUPLE_PROVIDER_RESULT_03", providerRecordHash: null, rawResponseSha256: sha(bytes) });
  snapshot.providerResultCode = "MIXED";
  snapshot.absenceEvidenceMode = "EXHAUSTIVE_LIST_WITH_UNVERIFIED_EVIDENCE_BLOCKED";
  snapshot.contentSha256 = jsonSha(snapshot.queries.map(({ rawResponseSha256: _ignored, ...value }) => value));
  snapshot.rawSha256 = jsonSha(snapshot.queries.map(({
    stationId, lineId, railOprIsttCd, lnCd, stinCd, rawResponseSha256,
    providerResultCode, terminalPolicy, providerRecordHash,
  }) => ({
    stationId, lineId, railOprIsttCd, lnCd, stinCd, rawResponseSha256,
    providerResultCode, terminalPolicy, providerRecordHash,
  })));
  const observation = observationFor(snapshot);
  const response = observation.rawArtifact.responses.find(({ stinCd }) => stinCd === "234-4");
  Object.assign(response, { providerResultCode: "03", rawResponseSha256: sha(bytes), byteSize: bytes.length, bodyBase64: bytes.toString("base64") });
  observation.rawArtifact.snapshotRawSha256 = snapshot.rawSha256;
  observation.rawArtifact.inventorySha256 = jsonSha(observation.rawArtifact.responses.map(({ bodyBase64: _ignored, ...value }) => value));
  return observation;
}

async function writeJson(target, value) { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, `${JSON.stringify(value, null, 2)}\n`); }

async function bindReleaseRequestToCandidate(root) {
  const candidatePath = path.join(root, "tools/datapack/release/candidate-build-spec.json");
  const requestPath = path.join(root, "tools/datapack/release/release-request.json");
  const candidate = JSON.parse(await readFile(candidatePath, "utf8"));
  const selectedSnapshotIds = new Set(candidate.sourceSnapshotIds);
  const snapshots = JSON.parse(await readFile(path.join(root, "tools/datapack/release/source-snapshots.json"), "utf8"));
  candidate.sourceSnapshotSetHash = sha(JSON.stringify(
    snapshots.filter(({ snapshotId }) => selectedSnapshotIds.has(snapshotId)),
  ));
  await writeJson(candidatePath, candidate);
  const candidateBytes = await readFile(candidatePath);
  const request = JSON.parse(await readFile(requestPath, "utf8"));
  await writeJson(requestPath, {
    ...request,
    candidateId: candidate.candidateId,
    buildSpecSha256: sha(candidateBytes),
    sourceSnapshotSetHash: candidate.sourceSnapshotSetHash,
    approvedLedgerHash: candidate.approvedAliasLedgerHash,
  });
}

// 첫 등록 테스트는 원천의 원장 행과 inventory 증거가 없는 상태를 전제로 한다. 정기 갱신 PR이 그 원천을 등록하면 커밋된 저장소는 등록 뒤 상태가 되므로,
// fixture는 저장소의 등록 여부와 무관하게 등록 전 상태로 만든다. 원장 행·증거·등록기가 쓰는 확인 문구만 걷어내고 나머지는 커밋된 값을 그대로 쓴다.
const FIRST_REGISTRATION_SOURCE_IDS = Object.freeze([ESCALATOR_SOURCE_ID]);
function withoutFirstRegistration(inventory, ledger) {
  for (const sourceId of FIRST_REGISTRATION_SOURCE_IDS) {
    const source = inventory.sources.find(({ id }) => id === sourceId);
    delete source.accessibilityAdmissionEvidence;
    delete source.admissionEvidence.productionUseNoteKo;
  }
  return ledger.filter(({ sourceId }) => !FIRST_REGISTRATION_SOURCE_IDS.includes(sourceId));
}

// #862 결정 C: 사전 검사가 전국 fan-in 선택을 판정하므로 수도권 pilot으로 줄인 합성 저장소가 아니라 커밋된 전국 입력을 쓴다.
// 사전 검사가 읽는 파일만 복사한다. 등록된 시설 원천은 표준 원천뿐이고, 그 증거 snapshot을 inventory가 가리키는 경로 그대로 복사한다.
async function copyCommittedReleaseInputs(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const relative of FIXTURE_INPUTS) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(REPOSITORY_ROOT, relative), target);
  }
  const inventoryPath = path.join(root, "tools/datapack/source-inventory.json");
  const ledgerPath = path.join(root, "tools/datapack/release/source-snapshots.json");
  const [inventory, ledger] = await Promise.all([readFile(inventoryPath, "utf8").then(JSON.parse), readFile(ledgerPath, "utf8").then(JSON.parse)]);
  const snapshotPath = inventory.sources.find(({ id }) => id === STANDARD_SOURCE_ID).accessibilityAdmissionEvidence.snapshotPath;
  await mkdir(path.dirname(path.join(root, snapshotPath)), { recursive: true });
  await cp(path.join(REPOSITORY_ROOT, snapshotPath), path.join(root, snapshotPath));
  const filteredLedger = withoutFirstRegistration(inventory, ledger);
  const refreshedRetentionBySnapshotId = new Map();
  for (const row of filteredLedger) {
    if (typeof row.freshnessExpiresAt === "string" && Date.parse(row.freshnessExpiresAt) <= NOW.getTime()) {
      row.freshnessExpiresAt = new Date(NOW.getTime() + 86_400_000).toISOString();
    }
    if (typeof row.rawRetentionExpiresAt === "string" && Date.parse(row.rawRetentionExpiresAt) <= NOW.getTime()) {
      const extendedRetention = new Date(NOW.getTime() + 86_400_000).toISOString();
      row.rawRetentionExpiresAt = extendedRetention;
      if (row.rawReceipt && typeof row.rawReceipt === "object" && typeof row.rawReceipt.rawRetentionExpiresAt === "string") {
        row.rawReceipt.rawRetentionExpiresAt = extendedRetention;
      }
      refreshedRetentionBySnapshotId.set(row.snapshotId, extendedRetention);
    }
  }
  if (refreshedRetentionBySnapshotId.size > 0) {
    const candidatePath = path.join(root, "tools/datapack/release/candidate-build-spec.json");
    const candidate = JSON.parse(await readFile(candidatePath, "utf8"));
    for (const projection of candidate.sourceSnapshots ?? []) {
      const extended = refreshedRetentionBySnapshotId.get(projection.snapshotId);
      if (extended) projection.rawRetentionExpiresAt = extended;
    }
    await writeJson(candidatePath, candidate);
  }
  await writeJson(ledgerPath, filteredLedger);
  await writeJson(inventoryPath, inventory);
  return root;
}

async function currentReleaseFixture(t) {
  const root = await copyCommittedReleaseInputs(t, "facility-current-release-");
  // 커밋된 capital-route-topology 행의 credentialRedacted 누락은 별도 테스트가 막는다. 나머지 테스트에서는 채운다.
  const ledgerPath = path.join(root, "tools/datapack/release/source-snapshots.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  for (const row of ledger.filter(({ sourceId }) => sourceId === "capital-route-topology")) row.credentialRedacted = true;
  await writeJson(ledgerPath, ledger);
  await bindReleaseRequestToCandidate(root);
  return root;
}

async function finalizeFixture(t, { prepared = false, observationFreshUntil } = {}) {
  const root = await currentReleaseFixture(t);
  const operationRoot = await mkdtemp(path.join(tmpdir(), "facility-finalize-operation-"));
  t.after(() => rm(operationRoot, { recursive: true, force: true }));
  const load = (relative) => readFile(path.join(root, relative));
  const [canonicalPackBytes, coverageTargetsBytes, providerCodeCatalogBytes, routeRostersBytes, sourceInventoryBytes] = await Promise.all([
    load("tools/datapack/release/capital-production-canonical-pack.json"), load("tools/datapack/nationwide-coverage-targets.json"),
    load("tools/datapack/sources/kric-provider-code-catalog-20260228.json"), load(CURRENT_ROUTE_ROSTERS_PATH), load("tools/datapack/source-inventory.json"),
  ]);
  const plan = buildCurrentCapitalFacilityCollectionPlan({ canonicalPackBytes, coverageTargetsBytes, providerCodeCatalogBytes, routeRostersBytes, sourceInventoryBytes });
  const snapshot = nextSnapshot(plan, observationFreshUntil); const snapshotBytes = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`);
  const snapshotsPath = path.join(root, "tools/datapack/release/source-snapshots.json"); const inventoryPath = path.join(root, "tools/datapack/source-inventory.json");
  const snapshots = JSON.parse(await readFile(snapshotsPath, "utf8")); const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  const candidate = JSON.parse(await readFile(path.join(root, "tools/datapack/release/candidate-build-spec.json"), "utf8"));
  // #1007: 후속 snapshot은 후보 pin이 아니라 원장 head 위에 쌓는다. 정기 갱신 직후에는 pin이 head보다 앞선 사슬 구성원이라, pin 위에 쌓으면 fork가 된다.
  const pinnedId = candidate.sourceSnapshots.find(({ sourceId }) => sourceId === snapshot.sourceId)?.snapshotId;
  const { headsBySource, chainsBySource } = validateLineage(snapshots);
  assert.ok(chainsBySource[snapshot.sourceId]?.includes(pinnedId), "candidate source pin is a ledger lineage member");
  const previous = snapshots.find(({ snapshotId }) => snapshotId === headsBySource[snapshot.sourceId]); assert.ok(previous);
  const dateToken = snapshot.capturedAt.slice(0, 10).replaceAll("-", "");
  const next = { ...structuredClone(previous), snapshotId: snapshot.snapshotId, previousSnapshotId: previous.snapshotId, retrievedAt: snapshot.capturedAt, sourceUpdatedAt: snapshot.capturedAt, rowCount: 0, coverageCount: plan.counts.providerTupleCount, rawSha256: "a".repeat(64), rawObjectUri: `oci://axvym6vk8g7i/easysubway-datapacks/source-raw/kric-station-convenience-standard/${dateToken}/${"a".repeat(64)}.json`, redactedRequestFingerprint: snapshot.redactedRequestFingerprint, schemaFingerprint: snapshot.schemaFingerprint, contentSha256: snapshot.contentSha256, freshnessExpiresAt: snapshot.freshUntil, rawRetentionExpiresAt: snapshot.freshUntil };
  const governanceBytes = await load("tools/datapack/source-governance-policy.json"); const governance = JSON.parse(governanceBytes);
  const freshnessPolicy = JSON.parse(await load("release/product-gates/datapack-freshness-sla.json"));
  next.freshnessExpiresAt = deriveFreshnessExpiresAt({ policy: freshnessPolicy, sourceClassId: "static_accessibility_facility", basisAt: snapshot.capturedAt, evaluationAt: NOW.toISOString() });
  next.rawRetentionExpiresAt = deriveRawRetentionExpiresAt({ policy: governance, sourceId: next.sourceId, retrievedAt: snapshot.capturedAt });
  next.governancePolicyVersion = governance.policyVersion; next.governancePolicySha256 = sha(governanceBytes);
  next.rawReceipt = { ...next.rawReceipt, snapshotId: next.snapshotId, snapshotRawSha256: snapshot.rawSha256, rawObjectSha256: next.rawSha256, capturedAt: snapshot.capturedAt, storedAt: new Date(CURRENT_SOURCE_HEAD_AT + 90_000).toISOString(), byteSize: 213, snapshotFileSha256: sha(snapshotBytes) };
  next.diffSummary = buildSnapshotDiff(previous, next); snapshots.push(next);
  const source = inventory.sources.find(({ id }) => id === next.sourceId); next.adminReviewRecordHash = source.admissionEvidence.adminReviewRecordHash; source.retrievedAt = snapshot.capturedAt.slice(0, 10); source.observedDataUpdatedAt = snapshot.capturedAt.slice(0, 10);
  source.accessibilityAdmissionEvidence = { ...source.accessibilityAdmissionEvidence, snapshotId: next.snapshotId, capturedAt: snapshot.capturedAt, observedAt: snapshot.capturedAt, freshUntil: snapshot.freshUntil, rawSha256: snapshot.rawSha256, contentSha256: snapshot.contentSha256, schemaFingerprint: snapshot.schemaFingerprint, snapshotPath: `tools/datapack/sources/${next.snapshotId}.json`, snapshotFileSha256: sha(snapshotBytes), absenceEvidenceMode: "EXHAUSTIVE_LIST", licenseEvidenceHash: source.admissionEvidence.licenseEvidenceHash };
  await writeJson(snapshotsPath, snapshots); await writeJson(inventoryPath, inventory);
  const observationRoot = path.join(operationRoot, "observation");
  const planBytes = Buffer.from(canonicalCurrentCapitalFacilityCollectionPlanJson(plan));
  await writeKricStandardAccessibilityObservation({ outputRoot: observationRoot, observation: observationFor(snapshot) });
  const [manifestBytes, observedSnapshotBytes, rawBytes] = await Promise.all([readFile(path.join(observationRoot, "observation.json"), "utf8"), readFile(path.join(observationRoot, `${snapshot.snapshotId}.json`)), readFile(path.join(observationRoot, `${snapshot.snapshotId}.raw.json`))]);
  next.rawSha256 = sha(rawBytes); next.rawObjectUri = `oci://axvym6vk8g7i/easysubway-datapacks/source-raw/${next.sourceId}/${dateToken}/${next.rawSha256}.json`;
  next.rawReceipt = { ...next.rawReceipt, rawObjectSha256: next.rawSha256, byteSize: rawBytes.length, snapshotFileSha256: sha(snapshotBytes) };
  next.diffSummary = buildSnapshotDiff(previous, next); await writeJson(snapshotsPath, snapshots);
  if (prepared) {
    const preparedRoot = path.join(operationRoot, "prepared");
    await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot: root, operationRoot: preparedRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    const preparedJournal = JSON.parse(await readFile(path.join(preparedRoot, "journal.json"), "utf8"));
    await rm(preparedRoot, { recursive: true, force: true });
    await writeFile(path.join(operationRoot, "plan.json"), planBytes);
    await writeJson(path.join(operationRoot, "journal.json"), { ...preparedJournal, phase: "FINALIZE_STARTED", planSha256: sha(planBytes), completedObservation: { snapshotId: snapshot.snapshotId, manifestSha256: sha(Buffer.from(manifestBytes)), snapshotSha256: sha(observedSnapshotBytes), rawSha256: sha(rawBytes) }, completedStages: {} });
  } else {
    await writeFile(path.join(operationRoot, "plan.json"), planBytes);
    await writeJson(path.join(operationRoot, "journal.json"), { schemaVersion: 1, artifactKind: "current-capital-facility-operation-journal", sourceId: STANDARD_SOURCE_ID, phase: "FINALIZE_STARTED", expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, planSha256: sha(planBytes), completedObservation: { snapshotId: snapshot.snapshotId, manifestSha256: sha(Buffer.from(manifestBytes)), snapshotSha256: sha(observedSnapshotBytes), rawSha256: sha(rawBytes) }, completedStages: {} });
  }
  return { root, operationRoot, snapshot, snapshotBytes, rawBytes, plan, ledger: next };
}

function receipt(fixture) {
  const rawObjectSha256 = sha(fixture.rawBytes);
  return {
    schemaVersion: 1,
    artifactKind: "kric-accessibility-raw-object-receipt",
    sourceId: fixture.snapshot.sourceId,
    snapshotId: fixture.snapshot.snapshotId,
    snapshotRawSha256: fixture.snapshot.rawSha256,
    capturedAt: fixture.snapshot.capturedAt,
    snapshotFileSha256: sha(fixture.snapshotBytes),
    rawObjectUri: `oci://axvym6vk8g7i/easysubway-datapacks/source-raw/${fixture.snapshot.sourceId}/${fixture.snapshot.capturedAt.slice(0, 10).replaceAll("-", "")}/${rawObjectSha256}.json`,
    rawObjectSha256,
    byteSize: fixture.rawBytes.length,
    storedAt: new Date(CURRENT_SOURCE_HEAD_AT + 90_000).toISOString(),
    rawRetentionExpiresAt: fixture.ledger.rawRetentionExpiresAt,
  };
}

async function publishedRecoveryFixture(t, options) {
  const source = await finalizeFixture(t, options);
  const sourceReceipt = receipt(source);
  const receiptBytes = Buffer.from(`${JSON.stringify(sourceReceipt, null, 2)}\n`);
  await writeFile(path.join(source.operationRoot, "receipt.json"), receiptBytes);
  const journalPath = path.join(source.operationRoot, "journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  journal.collectionStartedAt = source.snapshot.capturedAt;
  journal.finalizeObservedAt = NOW.toISOString();
  journal.completedStages = { published: { snapshotId: source.snapshot.snapshotId, receiptSha256: sha(receiptBytes) }, registered: { ignored: true } };
  await writeJson(journalPath, journal);
  return { source, sourceReceipt, receiptBytes, journal, journalPath };
}

async function finalizedPublishedRecoveryFixture(t) {
  const source = await finalizeFixture(t);
  const sourceReceipt = receipt(source);
  const receiptBytes = Buffer.from(`${JSON.stringify(sourceReceipt, null, 2)}\n`);
  await writeFile(path.join(source.operationRoot, "receipt.json"), receiptBytes);
  const beforeFinalizeJournalPath = path.join(source.operationRoot, "journal.json");
  const beforeFinalizeJournal = JSON.parse(await readFile(beforeFinalizeJournalPath, "utf8"));
  await writeJson(beforeFinalizeJournalPath, { ...beforeFinalizeJournal, collectionStartedAt: source.snapshot.capturedAt });
  await main(["--phase", "finalize", "--operation-root", source.operationRoot], {
    repositoryRoot: source.root,
    now: NOW,
    env: {},
    execFileImpl: exactMainExec,
    registerImpl: async ({ snapshotTargetPath }) => {
      await mkdir(path.dirname(snapshotTargetPath), { recursive: true });
      await writeFile(snapshotTargetPath, source.snapshotBytes);
    },
  });
  const journalPath = path.join(source.operationRoot, "journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  assert.equal(journal.phase, "FINALIZED");
  return { source, sourceReceipt, receiptBytes, journal, journalPath };
}

test("collect records failure after COLLECTION_STARTED and never resumes a provider call", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-operation-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const root = path.join(temporaryRoot, "operation");
  const repositoryRoot = await currentReleaseFixture(t);
  const sha = EXACT_MAIN;
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: root, expectedMainSha: sha, expectedFacilityHeadSha: sha, execFileImpl: exactMainExec, now: NOW });
  let calls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: root, serviceKey: "test", now: NOW, execFileImpl: async (file, args) => file === "git" ? exactMainExec(file, args) : ({ stdout: args[0] === "sts" ? "123456789012\n" : "" }), collectImpl: async () => { calls += 1; throw new Error("network"); } }), /network/);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(await readFile(path.join(root, "journal.json"), "utf8")).phase, "COLLECTION_FAILED");
  await assert.rejects(collectCurrentCapitalFacilityOperation({ operationRoot: root, serviceKey: "test", collectImpl: async () => { calls += 1; } }), /PREPARED/);
  assert.equal(calls, 1);
});

test("collect journals a complete exact terminal observation as COLLECTED without replay", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-operation-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const operationRoot = path.join(temporaryRoot, "operation");
  const repositoryRoot = await currentReleaseFixture(t);
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const plan = JSON.parse(await readFile(path.join(operationRoot, "plan.json"), "utf8"));
  const result = await collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: async (file, args) => file === "git" ? exactMainExec(file, args) : ({ stdout: args[0] === "sts" ? "123456789012\n" : "" }),
    now: NOW, collectImpl: async () => terminalObservationFor(plan),
  });
  assert.deepEqual(result, { snapshotId: nextSnapshot(plan).snapshotId, requestCount: plan.counts.providerTupleCount, status: "COLLECTED" });
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).phase, "COLLECTED");
});

test("collection preflight accepts the scope-bound expanded source set", async (t) => {
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-source-set-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN,
    execFileImpl: exactMainExec, now: NOW });
  const reachedCollector = new Error("test collector boundary reached");
  let calls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV,
    now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { calls += 1; throw reachedCollector; },
  }), (error) => error === reachedCollector);
  assert.equal(calls, 1);
});

// 커밋된 전국 후보 spec을 수도권 pilot 모양으로 투영하지 않고 그대로 쓴다.
// 환승 원천이 가장 최근 갱신돼 원장 맨 끝에 온 경우에도 비말단 순서 계약을 검증할 수 있게 직전 선택 원천 앞으로 옮긴다.
async function committedNationwideReleaseFixture(t) {
  const root = await copyCommittedReleaseInputs(t, "facility-nationwide-release-");
  const candidatePath = path.join(root, "tools/datapack/release/candidate-build-spec.json");
  const ledgerPath = path.join(root, "tools/datapack/release/source-snapshots.json");
  const candidate = JSON.parse(await readFile(candidatePath, "utf8"));
  if (candidate.sourceSnapshots.at(-1)?.sourceId === "seoul-metro-transfer-distance-duration" && candidate.sourceSnapshots.length >= 2) {
    const transferProjection = candidate.sourceSnapshots.pop();
    const priorProjection = candidate.sourceSnapshots.pop();
    candidate.sourceSnapshots.push(transferProjection, priorProjection);
    candidate.sourceSnapshotIds = candidate.sourceSnapshots.map(({ snapshotId }) => snapshotId);
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    const transferLedgerIndex = ledger.findIndex(({ snapshotId }) => snapshotId === transferProjection.snapshotId);
    const priorLedgerIndex = ledger.findIndex(({ snapshotId }) => snapshotId === priorProjection.snapshotId);
    if (transferLedgerIndex > priorLedgerIndex && priorLedgerIndex >= 0) {
      const [transferRow] = ledger.splice(transferLedgerIndex, 1);
      ledger.splice(priorLedgerIndex, 0, transferRow);
      await writeJson(ledgerPath, ledger);
    }
    await writeJson(candidatePath, candidate);
  }
  await bindReleaseRequestToCandidate(root);
  return root;
}

test("collection preflight accepts the committed nationwide candidate order without a terminal TRANSFER", async (t) => {
  const repositoryRoot = await committedNationwideReleaseFixture(t);
  const candidate = JSON.parse(await readFile(path.join(repositoryRoot, "tools/datapack/release/candidate-build-spec.json"), "utf8"));
  assert.equal(candidate.productionScopeId, "nationwide_routing_android_v1");
  assert.ok(candidate.sourceSnapshots.some(({ sourceId }) => sourceId === "seoul-metro-transfer-distance-duration"));
  assert.notEqual(candidate.sourceSnapshots.at(-1).sourceId, "seoul-metro-transfer-distance-duration");
  const parent = await mkdtemp(path.join(tmpdir(), "facility-nationwide-preflight-"));
  t.after(() => rm(parent, { recursive: true, force: true }));

  // credentialRedacted 표시가 없는 선택 원천 head는 엄격 검사가 막는다(capital-route-topology head에서 표시를 지워 재현).
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const topology = ledger.find(({ snapshotId }) => snapshotId === validateLineage(ledger).headsBySource["capital-route-topology"]);
  delete topology.credentialRedacted;
  await writeJson(ledgerPath, ledger);
  const asCommittedRoot = path.join(parent, "as-committed");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: asCommittedRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  let providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: asCommittedRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { providerCalls += 1; },
  }), /selected source ledger\/freshness binding mismatch/);
  assert.equal(providerCalls, 0);

  // 순서 계약만 분리해 보려고 그 한 행의 표시만 채운다. 다른 신선도·승인·라이선스 값은 커밋 그대로다.
  topology.credentialRedacted = true;
  await writeJson(ledgerPath, ledger);
  await bindReleaseRequestToCandidate(repositoryRoot);
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const reachedCollector = new Error("test collector boundary reached");
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { providerCalls += 1; throw reachedCollector; },
  }), (error) => error === reachedCollector);
  assert.equal(providerCalls, 1);
});

test("collection preflight still rejects a nationwide candidate without the TRANSFER source", async (t) => {
  const repositoryRoot = await committedNationwideReleaseFixture(t);
  const candidatePath = path.join(repositoryRoot, "tools/datapack/release/candidate-build-spec.json");
  const scopePath = path.join(repositoryRoot, "release/product-gates/production-datapack-scope.json");
  const inventoryPath = path.join(repositoryRoot, "tools/datapack/source-inventory.json");
  const candidate = JSON.parse(await readFile(candidatePath, "utf8"));
  const transferIndex = candidate.sourceSnapshots.findIndex(({ sourceId }) => sourceId === "seoul-metro-transfer-distance-duration");
  candidate.sourceSnapshots.splice(transferIndex, 1);
  candidate.sourceSnapshotIds.splice(transferIndex, 1);
  // scope와 inventory에서도 함께 빼서 원천 집합 검사만으로는 잡히지 않는 후보를 만든다.
  const scope = JSON.parse(await readFile(scopePath, "utf8"));
  scope.productionSourceSet.requiredSourceIds = scope.productionSourceSet.requiredSourceIds
    .filter((sourceId) => sourceId !== "seoul-metro-transfer-distance-duration");
  await writeJson(scopePath, scope);
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  inventory.sources.find(({ id }) => id === "seoul-metro-transfer-distance-duration").requiredForProductionPack = false;
  await writeJson(inventoryPath, inventory);
  candidate.sourceInventorySha256 = sha(JSON.stringify(inventory));
  candidate.networkEdgeEvidence.sourceInventory.sha256 = sha(await readFile(inventoryPath));
  await writeJson(candidatePath, candidate);
  await bindReleaseRequestToCandidate(repositoryRoot);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-nationwide-transfer-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  let providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { providerCalls += 1; },
  }), /selected TRANSFER source is missing/);
  assert.equal(providerCalls, 0);
});

// #862 결정 C: 다른 원천 갱신은 후보 spec을 다시 만들지 않는다. 그 뒤에도 FACILITY가 돌 수 있도록
// 사전 검사는 후보 spec이 아니라 fan-in이 고르는 원천의 원장 head를 같은 기준으로 판정한다.
test("collection preflight judges fan-in selected ledger heads instead of the candidate spec (#862 결정 C)", async (t) => {
  const repositoryRoot = await committedNationwideReleaseFixture(t);
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  const candidate = JSON.parse(await readFile(path.join(repositoryRoot, "tools/datapack/release/candidate-build-spec.json"), "utf8"));
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  // 커밋된 capital-route-topology 행의 credentialRedacted 누락은 별도 검사로 막힌다(위 테스트). 여기서는 채운다.
  const topologyId = candidate.sourceSnapshots.find(({ sourceId }) => sourceId === "capital-route-topology").snapshotId;
  ledger.find(({ snapshotId }) => snapshotId === topologyId).credentialRedacted = true;
  // 다른 원천(인천 접근성)이 후보 재생성 없이 새 원장 head를 등록한 상태를 만든다.
  const priorId = candidate.sourceSnapshots.find(({ sourceId }) => sourceId === "incheon-transit-accessibility").snapshotId;
  const currentHeadId = validateLineage(ledger).headsBySource["incheon-transit-accessibility"];
  const currentHead = ledger.find(({ snapshotId }) => snapshotId === currentHeadId);
  const successor = {
    ...structuredClone(currentHead),
    snapshotId: `${currentHead.snapshotId}-successor`,
    previousSnapshotId: currentHead.snapshotId,
    retrievedAt: new Date(Math.max(Date.parse(currentHead.retrievedAt) + 1_000, NOW.getTime() - 30_000)).toISOString(),
    freshnessExpiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
  };
  delete successor.rootSupersession;
  successor.diffSummary = buildSnapshotDiff(currentHead, successor);
  ledger.push(successor);
  await writeJson(ledgerPath, ledger);
  await bindReleaseRequestToCandidate(repositoryRoot);
  assert.ok(candidate.sourceSnapshotIds.includes(priorId));

  const parent = await mkdtemp(path.join(tmpdir(), "facility-fan-in-heads-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const freshRoot = path.join(parent, "fresh");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: freshRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const reachedCollector = new Error("test collector boundary reached");
  let providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: freshRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { providerCalls += 1; throw reachedCollector; },
  }), (error) => error === reachedCollector);
  assert.equal(providerCalls, 1);

  // 같은 기준: 새 head가 만료면 후보가 그 이전 snapshot을 가리키더라도 수집 전에 막는다.
  successor.freshnessExpiresAt = NOW.toISOString();
  await writeJson(ledgerPath, ledger);
  const expiredRoot = path.join(parent, "expired");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: expiredRoot,
    expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: expiredRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    collectImpl: async () => { providerCalls += 1; },
  }), /selected source ledger\/freshness binding mismatch/);
  assert.equal(providerCalls, 0);

  // 교체 예외는 FACILITY 원천 2개뿐이다. 만료된 다른 원천은 교체 대상으로 넘겨도 막는다.
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: expiredRoot, serviceKey: "test", env: OCI_ENV, now: NOW, execFileImpl: exactMainExec,
    replacingSourceIds: ["kric-station-convenience-standard", "incheon-transit-accessibility"],
    collectImpl: async () => { providerCalls += 1; },
  }), /replacement source identity mismatch/);
  assert.equal(providerCalls, 0);
});

test("missing OCI PAR preflight stops before COLLECTION_STARTED and provider call 0", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-operation-")); const root = path.join(temporaryRoot, "operation");
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const repositoryRoot = await currentReleaseFixture(t); const sha = EXACT_MAIN;
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: root, expectedMainSha: sha, expectedFacilityHeadSha: sha, execFileImpl: exactMainExec, now: NOW });
  let calls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: root, serviceKey: "test", env: {}, now: NOW, execFileImpl: exactMainExec, collectImpl: async () => { calls += 1; } }), /EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL/);
  assert.equal(calls, 0); assert.equal(JSON.parse(await readFile(path.join(root, "journal.json"), "utf8")).phase, "PREPARED");
});

test("stale prepared main stops before provider call", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-operation-")); const operationRoot = path.join(temporaryRoot, "operation");
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const repositoryRoot = await currentReleaseFixture(t);
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec });
  const journalPath = path.join(operationRoot, "journal.json"); const journal = JSON.parse(await readFile(journalPath, "utf8")); journal.expectedMainSha = "0".repeat(40); await writeJson(journalPath, journal);
  let unexpectedCalls = 0; let kricCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot, serviceKey: "test", execFileImpl: async (file, args) => {
    if (file === "git") return exactMainExec(file, args); unexpectedCalls += 1; return { stdout: "" };
  }, collectImpl: async () => { kricCalls += 1; } }), /exact facility repository preflight/);
  journal.expectedMainSha = EXACT_MAIN; await writeJson(journalPath, journal); await writeFile(path.join(operationRoot, "plan.json"), "{}\n");
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot, serviceKey: "test", execFileImpl: async (file, args) => {
    if (file === "git") return exactMainExec(file, args); unexpectedCalls += 1; return { stdout: "" };
  }, collectImpl: async () => { kricCalls += 1; } }), /operation plan identity mismatch/);
  assert.equal(unexpectedCalls, 0); assert.equal(kricCalls, 0);
});

test("missing KRIC_SERVICE_KEY leaves PREPARED before any claim", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-operation-")); const operationRoot = path.join(temporaryRoot, "operation"); t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const repositoryRoot = await currentReleaseFixture(t);
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec });
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot, execFileImpl: exactMainExec }), /KRIC_SERVICE_KEY/);
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).phase, "PREPARED");
});

test("current release preflight rejects a missing required source before a provider call", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "facility-source-preflight-"));
  const operationRoot = path.join(temporaryRoot, "operation");
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const repositoryRoot = await currentReleaseFixture(t);
  // production scope가 요구하는 원천을 fan-in이 고르지 않는 상태(생산 사용 미승인)를 만든다.
  const inventoryPath = path.join(repositoryRoot, "tools/datapack/source-inventory.json");
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  const incheon = inventory.sources.find(({ id }) => id === "incheon-transit-accessibility");
  assert.ok(incheon);
  incheon.productionUseAllowed = false;
  incheon.capabilities.facility.productionUseAllowed = false;
  incheon.admissionEvidence.decision = "PENDING";
  await writeJson(inventoryPath, inventory);
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec });
  let providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec, now: NOW,
    collectImpl: async () => { providerCalls += 1; },
  }), /selected source set mismatch/);
  assert.equal(providerCalls, 0);
});

test("terminal source preflight may replace only an expired KRIC predecessor", async (t) => {
  const repositoryRoot = await currentReleaseFixture(t);
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  const candidatePath = path.join(repositoryRoot, "tools/datapack/release/candidate-build-spec.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const candidate = JSON.parse(await readFile(candidatePath, "utf8"));
  // #1007: 사전 검사는 후보 pin이 아니라 원장 head를 판정한다. 정기 갱신 직후에는 pin이 head보다 앞선 사슬 구성원이므로 head 행을 만료시킨다.
  const heads = validateLineage(ledger).headsBySource;
  const kricId = heads["kric-station-convenience-standard"];
  const kric = ledger.find(({ snapshotId }) => snapshotId === kricId);
  assert.ok(kric);
  kric.freshnessExpiresAt = NOW.toISOString();
  await writeJson(ledgerPath, ledger);
  await bindReleaseRequestToCandidate(repositoryRoot);

  const parent = await mkdtemp(path.join(tmpdir(), "facility-terminal-source-preflight-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "kric-only");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID,
    repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW,
  });
  const plan = JSON.parse(await readFile(path.join(operationRoot, "plan.json"), "utf8"));
  let providerCalls = 0;
  await assert.doesNotReject(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec,
    now: NOW, replacingSourceId: "kric-station-convenience-standard",
    collectImpl: async () => { providerCalls += 1; return observationFor(nextSnapshot(plan)); },
  }));
  assert.equal(providerCalls, 1);

  const seoulId = heads["seoul-metro-accessibility"];
  const seoul = ledger.find(({ snapshotId }) => snapshotId === seoulId);
  assert.ok(seoul);
  seoul.freshnessExpiresAt = NOW.toISOString();
  await writeJson(ledgerPath, ledger);
  await bindReleaseRequestToCandidate(repositoryRoot);
  const staleOtherRoot = path.join(parent, "stale-other");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID,
    repositoryRoot, operationRoot: staleOtherRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW,
  });
  providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: staleOtherRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec,
    now: NOW, replacingSourceId: "kric-station-convenience-standard",
    collectImpl: async () => { providerCalls += 1; },
  }), /selected source ledger\/freshness binding mismatch/);
  assert.equal(providerCalls, 0);

  const exactPairRoot = path.join(parent, "exact-pair");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID,
    repositoryRoot, operationRoot: exactPairRoot, expectedMainSha: EXACT_MAIN,
    expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW,
  });
  await assert.doesNotReject(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: exactPairRoot, serviceKey: "test", env: OCI_ENV,
    execFileImpl: exactMainExec, now: NOW,
    replacingSourceIds: ["kric-station-convenience-standard", "seoul-metro-accessibility"],
    collectImpl: async () => { providerCalls += 1; return observationFor(nextSnapshot(plan)); },
  }));
  assert.equal(providerCalls, 1);
});

test("selected FACILITY collection binds exact main, head, and ancestry before provider access", async (t) => {
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-selected-head-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  const exactTupleExec = async (file, args) => {
    assert.equal(file, "git");
    if (args[0] === "status") return { stdout: "" };
    if (args[0] === "merge-base") {
      assert.deepEqual(args, ["merge-base", "--is-ancestor", EXACT_MAIN, EXACT_FACILITY_HEAD]);
      return { stdout: "" };
    }
    return { stdout: `${args[1] === "HEAD" ? EXACT_FACILITY_HEAD : EXACT_MAIN}\n` };
  };
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID,
    repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN,
    expectedFacilityHeadSha: EXACT_FACILITY_HEAD, execFileImpl: exactTupleExec, now: NOW,
  });
  const journal = JSON.parse(await readFile(path.join(operationRoot, "journal.json")));
  assert.equal(journal.expectedMainSha, EXACT_MAIN);
  assert.equal(journal.expectedFacilityHeadSha, EXACT_FACILITY_HEAD);

  let providerCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, now: NOW,
    execFileImpl: async (file, args) => {
      if (args[0] === "status") return { stdout: "" };
      if (args[0] === "merge-base") return { stdout: "" };
      if (args[1] === "HEAD") return { stdout: `${EXACT_FACILITY_HEAD}\n` };
      return { stdout: `${"0".repeat(40)}\n` };
    },
    collectImpl: async () => { providerCalls += 1; },
  }), /exact facility repository preflight failed/);
  assert.equal(providerCalls, 0);
});

test("expired or license-drift governance stops before provider call", async (t) => {
  const repositoryRoot = await mkdtemp(path.join(tmpdir(), "facility-preflight-repository-")); const operationRoot = await mkdtemp(path.join(tmpdir(), "facility-preflight-operation-"));
  t.after(() => Promise.all([rm(repositoryRoot, { recursive: true, force: true }), rm(operationRoot, { recursive: true, force: true })]));
  await rm(operationRoot, { recursive: true, force: true });
  for (const relative of FIXTURE_INPUTS) { const target = path.join(repositoryRoot, relative); await mkdir(path.dirname(target), { recursive: true }); await cp(path.join(REPOSITORY_ROOT, relative), target); }
  await bindReleaseRequestToCandidate(repositoryRoot);
  const inventory = JSON.parse(await readFile(path.join(repositoryRoot, "tools/datapack/source-inventory.json"), "utf8")); const snapshotRelative = inventory.sources.find(({ id }) => id === "kric-station-convenience-standard").accessibilityAdmissionEvidence.snapshotPath;
  await mkdir(path.dirname(path.join(repositoryRoot, snapshotRelative)), { recursive: true }); await cp(path.join(REPOSITORY_ROOT, snapshotRelative), path.join(repositoryRoot, snapshotRelative));
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec });
  const governancePath = path.join(repositoryRoot, "tools/datapack/source-governance-policy.json"); const governance = JSON.parse(await readFile(governancePath, "utf8")); const review = governance.sources.find(({ sourceId }) => sourceId === "kric-station-convenience-standard").licenseReview; review.nextReviewAt = "invalid"; review.termsHash = "0".repeat(64); await writeJson(governancePath, governance);
  let unexpectedCalls = 0; let kricCalls = 0;
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot, serviceKey: "test", now: NOW, execFileImpl: async (file, args) => file === "git" ? exactMainExec(file, args) : (unexpectedCalls += 1, { stdout: "" }), collectImpl: async () => { kricCalls += 1; } }), /nextReviewAt/);
  assert.equal(unexpectedCalls, 0); assert.equal(kricCalls, 0);
});

test("CLI parser keeps collect and finalize one-shot boundaries explicit", () => {
  assert.deepEqual(parseArgs(["--phase", "collect", "--operation-root", "/private/op"]), { phase: "collect", "operation-root": "/private/op" });
  assert.throws(() => parseArgs(["--phase", "prepare", "--operation-root", "/private/op"]), /expected main SHA/);
  assert.throws(() => parseArgs(["--phase", "prepare", "--operation-root", "/private/op", "--expected-main-sha", "a"]), /expected facility head SHA/);
  assert.deepEqual(parseArgs(["--phase", "prepare", "--operation-root", "/private/op", "--repository-root", "/private/repository", "--expected-main-sha", "a", "--expected-facility-head-sha", "b", "--source-id", STANDARD_SOURCE_ID]), { phase: "prepare", "operation-root": "/private/op", "repository-root": "/private/repository", "expected-main-sha": "a", "expected-facility-head-sha": "b", "source-id": STANDARD_SOURCE_ID });
  assert.deepEqual(parseArgs(["--phase", "collect", "--operation-root", "/private/op", "--repository-root", "/private/repository", "--replacing-source-id", "kric-station-convenience-standard"]), { phase: "collect", "operation-root": "/private/op", "repository-root": "/private/repository", "replacing-source-id": "kric-station-convenience-standard" });
  assert.deepEqual(parseArgs(["--phase", "recover-published", "--operation-root", "/private/target", "--source-operation-root", "/private/source"]), { phase: "recover-published", "operation-root": "/private/target", "source-operation-root": "/private/source" });
  assert.throws(() => parseArgs(["--phase", "prepare", "--operation-root", "/private/op", "--expected-main-sha", "a", "--expected-bucket-owner", "123456789012"]), /operation arguments/);
});

test("published observation recovery adopts exact bytes into a clean prepared root without replay", async (t) => {
  const { source, sourceReceipt, receiptBytes: sourceReceiptBytes, journal: sourceJournal } = await publishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const sourcePlanPath = path.join(source.operationRoot, "plan.json");
  const sourcePlanBytes = await readFile(sourcePlanPath);
  const sourceSnapshotPath = path.join(source.operationRoot, "observation", `${source.snapshot.snapshotId}.json`);
  const sourceSnapshotBytes = await readFile(sourceSnapshotPath);

  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-target-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));
  const targetRoot = path.join(targetParent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: targetRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const result = await recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: targetRoot,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
  });
  assert.deepEqual(result, { snapshotId: source.snapshot.snapshotId, status: "RECOVERED_PUBLISHED" });
  const targetJournal = JSON.parse(await readFile(path.join(targetRoot, "journal.json"), "utf8"));
  assert.equal(targetJournal.phase, "FINALIZE_STARTED");
  assert.deepEqual(targetJournal.completedStages, { published: sourceJournal.completedStages.published });
  assert.equal(targetJournal.collectionStartedAt, source.snapshot.capturedAt);
  assert.equal(targetJournal.finalizeObservedAt, NOW.toISOString());
  assert.deepEqual(await readFile(path.join(targetRoot, "receipt.json")), sourceReceiptBytes);
  for (const file of ["observation.json", `${source.snapshot.snapshotId}.json`, `${source.snapshot.snapshotId}.raw.json`]) {
    assert.deepEqual(await readFile(path.join(targetRoot, "observation", file)), await readFile(path.join(source.operationRoot, "observation", file)));
  }

  async function preparedRoot(name) {
    const root = path.join(targetParent, name);
    await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: root, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    return root;
  }
  async function assertPreparedWithoutRecovery(root) {
    const journal = JSON.parse(await readFile(path.join(root, "journal.json"), "utf8"));
    assert.equal(journal.phase, "PREPARED");
    assert.deepEqual(journal.completedStages, {});
    await assert.rejects(readFile(path.join(root, "receipt.json")), /ENOENT/u);
    await assert.rejects(readFile(path.join(root, "observation", "observation.json")), /ENOENT/u);
  }

  const rejectedRoot = await preparedRoot("rejected-receipt");
  await writeJson(path.join(source.operationRoot, "receipt.json"), { ...sourceReceipt, snapshotId: "wrong" });
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: rejectedRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /published recovery receipt identity mismatch/u);
  await assertPreparedWithoutRecovery(rejectedRoot);
  await writeFile(path.join(source.operationRoot, "receipt.json"), sourceReceiptBytes);

  const planDriftRoot = await preparedRoot("rejected-plan");
  await writeFile(sourcePlanPath, Buffer.concat([sourcePlanBytes, Buffer.from("\n")]));
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: planDriftRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /operation plan identity mismatch/u);
  await assertPreparedWithoutRecovery(planDriftRoot);
  await writeFile(sourcePlanPath, sourcePlanBytes);

  const observationDriftRoot = await preparedRoot("rejected-observation");
  await writeFile(sourceSnapshotPath, Buffer.concat([sourceSnapshotBytes, Buffer.from("\n")]));
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: observationDriftRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /stored observation identity mismatch/u);
  await assertPreparedWithoutRecovery(observationDriftRoot);
  await writeFile(sourceSnapshotPath, sourceSnapshotBytes);

  const invalidSourceTupleRoot = await preparedRoot("rejected-source-tuple");
  const sourceJournalPath = path.join(source.operationRoot, "journal.json");
  const sourceJournalBytes = await readFile(sourceJournalPath);
  const invalidSourceJournal = JSON.parse(sourceJournalBytes);
  invalidSourceJournal.expectedFacilityHeadSha = EXACT_FACILITY_HEAD;
  await writeJson(sourceJournalPath, invalidSourceJournal);
  const invalidSourceTupleExec = (file, args) => {
    if (file === "git" && args[0] === "merge-base"
      && args[2] === EXACT_MAIN && args[3] === EXACT_FACILITY_HEAD) {
      throw new Error("not an ancestor");
    }
    return exactMainExec(file, args);
  };
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: invalidSourceTupleRoot,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: invalidSourceTupleExec,
    now: NOW,
  }), /source repository tuple is invalid/u);
  await assertPreparedWithoutRecovery(invalidSourceTupleRoot);
  await writeFile(sourceJournalPath, sourceJournalBytes);

  const nonAncestorRoot = await preparedRoot("rejected-ancestor");
  const nonAncestorExec = (file, args) => {
    if (file === "git" && args[0] === "merge-base") throw new Error("not an ancestor");
    return exactMainExec(file, args);
  };
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: nonAncestorRoot, sourceOperationRoot: source.operationRoot, execFileImpl: nonAncestorExec, now: NOW }), /source main is not an ancestor/u);
  await assertPreparedWithoutRecovery(nonAncestorRoot);

  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: targetRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /target must be PREPARED/u);
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: source.operationRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /roots must differ/u);
});

test("published recovery accepts a complete finalized source journal without replay", async (t) => {
  const { source, receiptBytes, journal } = await finalizedPublishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-finalized-recovery-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });

  const result = await recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW,
  });

  assert.deepEqual(result, { snapshotId: source.snapshot.snapshotId, status: "RECOVERED_PUBLISHED" });
  const targetJournal = JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8"));
  assert.equal(targetJournal.phase, "FINALIZE_STARTED");
  assert.deepEqual(targetJournal.completedStages, { published: journal.completedStages.published });
  assert.deepEqual(await readFile(path.join(operationRoot, "receipt.json")), receiptBytes);
});

test("retained FINALIZED publication recovery performs one OCI GET and reconstructs collector bytes", async (t) => {
  const { source, receiptBytes, journal } = await finalizedPublishedRecoveryFixture(t);
  await rm(path.join(source.operationRoot, "observation"), { recursive: true, force: true });
  await rm(path.join(source.operationRoot, "plan.json"));
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-retained-publication-recovery-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  let getCalls = 0;
  const result = await recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
    rawObjectClient: {
      readObject: async (objectKey) => {
        getCalls += 1;
        assert.equal(objectKey, `source-raw/${source.snapshot.sourceId}/${source.snapshot.capturedAt.slice(0, 10).replaceAll("-", "")}/${sha(source.rawBytes)}.json`);
        return { exists: true, body: source.rawBytes };
      },
    },
  });
  assert.deepEqual(result, { snapshotId: source.snapshot.snapshotId, status: "RECOVERED_PUBLISHED" });
  assert.equal(getCalls, 1);
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).phase, "FINALIZE_STARTED");
  assert.deepEqual(await readFile(path.join(operationRoot, "receipt.json")), receiptBytes);
  assert.equal(journal.phase, "FINALIZED");
});

test("published recovery runs current release preflight and rejects an expired observation before target mutation", async (t) => {
  // 전체 candidate 시계를 전진시키지 않고 복구 대상만 만료 경계에 둔다.
  const { source } = await publishedRecoveryFixture(t, { observationFreshUntil: NOW.toISOString() });
  const repositoryRoot = await currentReleaseFixture(t);
  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-preflight-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));
  const prepareTarget = async (name) => {
    const target = path.join(targetParent, name);
    await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: target, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    return target;
  };
  const assertUnchanged = async (target) => {
    assert.equal(JSON.parse(await readFile(path.join(target, "journal.json"), "utf8")).phase, "PREPARED");
    await assert.rejects(readFile(path.join(target, "receipt.json")), /ENOENT/u);
    await assert.rejects(readFile(path.join(target, "observation", "observation.json")), /ENOENT/u);
  };

  const invalidRelease = await prepareTarget("invalid-release");
  const invalidReleaseCalls = { preflight: 0, copy: 0, journal: 0 };
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: invalidRelease,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
    releasePreflightImpl: async () => { invalidReleaseCalls.preflight += 1; throw new Error("selected source ledger/freshness binding mismatch"); },
    durableCreateImpl: async () => { invalidReleaseCalls.copy += 1; },
    journalWriteImpl: async () => { invalidReleaseCalls.journal += 1; },
  }), /selected source ledger\/freshness binding mismatch/u);
  assert.deepEqual(invalidReleaseCalls, { preflight: 1, copy: 0, journal: 0 });
  await assertUnchanged(invalidRelease);

  const expiredObservation = await prepareTarget("expired-observation");
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: expiredObservation,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
  }), /published recovery observation is stale/u);
  await assertUnchanged(expiredObservation);
});

test("published recovery serializes collection and resumes its own staged durable create", async (t) => {
  const { source } = await publishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-claim-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));

  const claimedTarget = path.join(targetParent, "claimed");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: claimedTarget, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  await mkdir(path.join(claimedTarget, ".collection-claim"), { mode: 0o700 });
  const blockedCalls = { copy: 0, journal: 0 };
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: claimedTarget,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
    durableCreateImpl: async () => { blockedCalls.copy += 1; },
    journalWriteImpl: async () => { blockedCalls.journal += 1; },
  }), /collection is already in progress/u);
  assert.deepEqual(blockedCalls, { copy: 0, journal: 0 });
  assert.equal(JSON.parse(await readFile(path.join(claimedTarget, "journal.json"), "utf8")).phase, "PREPARED");
  await assert.rejects(readFile(path.join(claimedTarget, "receipt.json")), /ENOENT/u);

  const resumedTarget = path.join(targetParent, "staged-resume");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: resumedTarget, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const stagingRoot = path.join(resumedTarget, ".published-recovery-create");
  let interrupted = false;
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: resumedTarget,
    sourceOperationRoot: source.operationRoot,
    execFileImpl: exactMainExec,
    now: NOW,
    durableCreateImpl: async (target, bytes, options) => {
      assert.equal(options?.stagingRoot, stagingRoot);
      await durableCreateBytes(target, bytes, {
        ...options,
        unlinkImpl: async (candidate) => {
          if (!interrupted && path.dirname(candidate) === stagingRoot) {
            interrupted = true;
            throw new Error("injected staged unlink interruption");
          }
          await unlink(candidate);
        },
      });
    },
  }), /injected staged unlink interruption/u);
  assert.equal(JSON.parse(await readFile(path.join(resumedTarget, "journal.json"), "utf8")).phase, "PREPARED");
  assert.equal((await readdir(stagingRoot)).length, 1);
  assert.equal((await recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: resumedTarget, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW })).status, "RECOVERED_PUBLISHED");
  await assert.rejects(readdir(stagingRoot), /ENOENT/u);
});

test("published recovery rejects escaped observation inventory and a resealed noncanonical plan before target mutation", async (t) => {
  const escaped = await publishedRecoveryFixture(t);
  const escapedRepositoryRoot = await currentReleaseFixture(t);
  const escapedParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-escaped-"));
  t.after(() => rm(escapedParent, { recursive: true, force: true }));
  const escapedTarget = path.join(escapedParent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot: escapedRepositoryRoot, operationRoot: escapedTarget, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const manifestPath = path.join(escaped.source.operationRoot, "observation", "observation.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const escapedFile = `../${escaped.source.snapshot.snapshotId}.json`;
  manifest.snapshotFile = escapedFile;
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(escaped.source.operationRoot, `${escaped.source.snapshot.snapshotId}.json`), escaped.source.snapshotBytes);
  await writeFile(manifestPath, manifestBytes);
  escaped.journal.completedObservation.manifestSha256 = sha(manifestBytes);
  await writeJson(escaped.journalPath, escaped.journal);
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot: escapedRepositoryRoot, operationRoot: escapedTarget, sourceOperationRoot: escaped.source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /observation inventory/u);
  assert.equal(JSON.parse(await readFile(path.join(escapedTarget, "journal.json"), "utf8")).phase, "PREPARED");
  await assert.rejects(readFile(path.join(escapedTarget, escaped.source.snapshot.snapshotId)), /ENOENT/u);

  const resealed = await publishedRecoveryFixture(t);
  const resealedRepositoryRoot = await currentReleaseFixture(t);
  const resealedTarget = path.join(escapedParent, "resealed");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot: resealedRepositoryRoot, operationRoot: resealedTarget, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const driftBytes = Buffer.from("{}\n");
  for (const [root, journalPath] of [[resealed.source.operationRoot, resealed.journalPath], [resealedTarget, path.join(resealedTarget, "journal.json")]]) {
    await writeFile(path.join(root, "plan.json"), driftBytes);
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.planSha256 = sha(driftBytes);
    await writeJson(journalPath, journal);
  }
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot: resealedRepositoryRoot, operationRoot: resealedTarget, sourceOperationRoot: resealed.source.operationRoot, execFileImpl: exactMainExec, now: NOW }), /canonical plan identity mismatch/u);
  assert.equal(JSON.parse(await readFile(path.join(resealedTarget, "journal.json"), "utf8")).phase, "PREPARED");
  await assert.rejects(readFile(path.join(resealedTarget, "receipt.json")), /ENOENT/u);
});

test("published recovery reconciles every exact partial copy and a failed journal transition without replay", async (t) => {
  const { source } = await publishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-resume-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));
  for (let failAt = 1; failAt <= 4; failAt += 1) {
    const target = path.join(targetParent, `copy-${failAt}`);
    await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: target, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    let calls = 0;
    await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
      repositoryRoot, operationRoot: target, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW,
      durableCreateImpl: async (target, bytes, options) => { calls += 1; if (calls === failAt) throw new Error("injected recovery copy failure"); await durableCreateBytes(target, bytes, options); },
    }), /injected recovery copy failure/u);
    assert.equal(JSON.parse(await readFile(path.join(target, "journal.json"), "utf8")).phase, "PREPARED");
    assert.equal((await recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: target, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW })).status, "RECOVERED_PUBLISHED");
  }

  const journalTarget = path.join(targetParent, "journal");
  await prepareCurrentCapitalFacilityOperation({ sourceId: STANDARD_SOURCE_ID, repositoryRoot, operationRoot: journalTarget, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: journalTarget, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW,
    journalWriteImpl: async () => { throw new Error("injected recovery journal failure"); },
  }), /injected recovery journal failure/u);
  assert.equal(JSON.parse(await readFile(path.join(journalTarget, "journal.json"), "utf8")).phase, "PREPARED");
  assert.equal((await recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot: journalTarget, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW })).status, "RECOVERED_PUBLISHED");
});

test("journal replace failure preserves the prior durable journal", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "facility-journal-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = path.join(directory, "journal.json"); await writeFile(journalPath, '{"phase":"PREPARED"}\n');
  await assert.rejects(syncWrite(journalPath, { phase: "COLLECTION_STARTED" }, { renameImpl: async () => { throw new Error("rename failed"); } }), /rename failed/);
  assert.equal(await readFile(journalPath, "utf8"), '{"phase":"PREPARED"}\n');
});

test("finalize crash-resume reconciles exact publish and registration effects without replay", async (t) => {
  const cases = [
    { stage: "published", expected: { register: 1 } },
    { stage: "partial", expected: { register: 1 } },
    { stage: "registered", expected: { register: 0 } },
  ];
  for (const { stage, expected } of cases) {
    const fixture = await finalizeFixture(t); const receiptPath = path.join(fixture.operationRoot, "receipt.json");
    const targetSnapshot = path.join(fixture.root, "tools/datapack/sources", `${fixture.snapshot.snapshotId}.json`);
    await writeJson(receiptPath, receipt(fixture));
    if (stage !== "published") { await mkdir(path.dirname(targetSnapshot), { recursive: true }); await writeFile(targetSnapshot, stage === "partial" ? "partial" : fixture.snapshotBytes); }
    const calls = { publish: 0, register: 0 };
    await main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
      repositoryRoot: fixture.root, now: NOW, env: {}, execFileImpl: exactMainExec,
      publishImpl: async () => { calls.publish += 1; throw new Error("published receipt must reconcile before replay"); },
      registerImpl: async ({ snapshotTargetPath }) => { calls.register += 1; await mkdir(path.dirname(snapshotTargetPath), { recursive: true }); await writeFile(snapshotTargetPath, fixture.snapshotBytes); },
    });
    assert.deepEqual(calls, { publish: 0, ...expected }, stage);
    assert.deepEqual(await readFile(targetSnapshot), fixture.snapshotBytes, stage);
    const journal = JSON.parse(await readFile(path.join(fixture.operationRoot, "journal.json"), "utf8"));
    assert.equal(journal.phase, "FINALIZED", stage);
    assert.equal(journal.snapshotId, fixture.snapshot.snapshotId, stage);
  }
});

test("finalize는 원본 게시·원장 등록에서 끝나고 후보·request·hash·FACILITY admission을 다시 만들지 않는다(#862 결정 C)", async (t) => {
  const fixture = await finalizeFixture(t);
  await writeJson(path.join(fixture.operationRoot, "receipt.json"), receipt(fixture));
  const candidateSide = [
    "tools/datapack/release/candidate-build-spec.json",
    "tools/datapack/release/release-request.json",
    "tools/datapack/release/hash-evidence.json",
  ];
  const before = await Promise.all(candidateSide.map((relative) => readFile(path.join(fixture.root, relative))));
  const calls = { publish: 0, register: 0, rebind: 0, admission: 0 };
  await main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
    repositoryRoot: fixture.root, now: NOW, env: {}, execFileImpl: exactMainExec,
    publishImpl: async () => { calls.publish += 1; throw new Error("published receipt must reconcile before replay"); },
    registerImpl: async ({ snapshotTargetPath }) => { calls.register += 1; await mkdir(path.dirname(snapshotTargetPath), { recursive: true }); await writeFile(snapshotTargetPath, fixture.snapshotBytes); },
    rebindImpl: async () => { calls.rebind += 1; throw new Error("source refresh must not rebind the candidate"); },
    buildAdmissionImpl: () => { calls.admission += 1; throw new Error("source refresh must not rebuild candidate-bound admission"); },
  });
  assert.deepEqual(calls, { publish: 0, register: 1, rebind: 0, admission: 0 });
  const after = await Promise.all(candidateSide.map((relative) => readFile(path.join(fixture.root, relative))));
  candidateSide.forEach((relative, index) => assert.deepEqual(after[index], before[index], relative));
  assert.deepEqual(await readFile(path.join(fixture.root, "tools/datapack/sources", `${fixture.snapshot.snapshotId}.json`)), fixture.snapshotBytes);
  const journal = JSON.parse(await readFile(path.join(fixture.operationRoot, "journal.json"), "utf8"));
  assert.equal(journal.phase, "FINALIZED");
  assert.deepEqual(Object.keys(journal.completedStages).sort(), ["published", "registered"]);
});

test("finalize fails closed for an existing partial receipt before publishing again", async (t) => {
  const fixture = await finalizeFixture(t); let published = 0;
  await writeJson(path.join(fixture.operationRoot, "receipt.json"), { ...receipt(fixture), snapshotId: "wrong-snapshot" });
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
    repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec, publishImpl: async () => { published += 1; },
  }), /published receipt identity mismatch/);
  assert.equal(published, 0);
});

test("finalize rejects a legacy journal before recovery effects", async (t) => {
  const fixture = await finalizeFixture(t); const journalPath = path.join(fixture.operationRoot, "journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")); journal.expectedBucketOwner = "123456789012"; await writeJson(journalPath, journal);
  let published = 0;
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
    repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec, publishImpl: async () => { published += 1; },
  }), /operation journal has unsupported keys/);
  assert.equal(published, 0);
});

test("finalize rejects a legacy receipt URI before recovery effects", async (t) => {
  const fixture = await finalizeFixture(t); await writeJson(path.join(fixture.operationRoot, "receipt.json"), {
    ...receipt(fixture), rawObjectUri: `s3://easysubway-datapacks/source-raw/${fixture.snapshot.sourceId}/20260817/${sha(fixture.rawBytes)}.json`,
  });
  let published = 0;
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
    repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec, publishImpl: async () => { published += 1; },
  }), /published receipt identity mismatch/);
  assert.equal(published, 0);
});

test("finalize rejects a replaced completed observation before publication", async (t) => {
  const fixture = await finalizeFixture(t); const observed = path.join(fixture.operationRoot, "observation", `${fixture.snapshot.snapshotId}.json`);
  await writeFile(observed, `${await readFile(observed, "utf8")}\n`); let published = 0;
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], { repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec, publishImpl: async () => { published += 1; } }), /stored observation identity mismatch/);
  assert.equal(published, 0);
});

test("inconsistent external receipt fails before registration reconciliation", async (t) => {
  const fixture = await finalizeFixture(t); const target = path.join(fixture.root, "tools/datapack/sources", `${fixture.snapshot.snapshotId}.json`);
  await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, fixture.snapshotBytes); await writeJson(path.join(fixture.operationRoot, "receipt.json"), { ...receipt(fixture), rawObjectSha256: "0".repeat(64) });
  let registrations = 0;
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], { repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec, registerImpl: async () => { registrations += 1; } }), /published receipt identity mismatch/);
  assert.equal(registrations, 0);
});

test("stored complete observation reconciles COLLECTION_STARTED without KRIC replay", async (t) => {
  const fixture = await finalizeFixture(t); const observationRoot = path.join(fixture.operationRoot, "observation");
  await rm(observationRoot, { recursive: true, force: true }); await writeKricStandardAccessibilityObservation({ outputRoot: observationRoot, observation: observationFor(fixture.snapshot) });
  const journalPath = path.join(fixture.operationRoot, "journal.json"); const journal = JSON.parse(await readFile(journalPath, "utf8")); journal.phase = "COLLECTION_STARTED"; await writeJson(journalPath, journal);
  let kricCalls = 0;
  const observation = await collectCurrentCapitalFacilityOperation({ repositoryRoot: fixture.root, operationRoot: fixture.operationRoot, collectImpl: async () => { kricCalls += 1; }, execFileImpl: exactMainExec, now: NOW });
  assert.equal(kricCalls, 0); assert.deepEqual(observation, { snapshotId: fixture.snapshot.snapshotId, requestCount: fixture.plan.counts.providerTupleCount, status: "COLLECTED" });
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).phase, "COLLECTED");
});

test("COLLECTION_STARTED reconciliation verifies the exact tuple before journal mutation", async (t) => {
  const fixture = await finalizeFixture(t);
  const journalPath = path.join(fixture.operationRoot, "journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  journal.phase = "COLLECTION_STARTED";
  await writeJson(journalPath, journal);
  const movedHeadExec = (file, args) => {
    if (file === "git" && args[0] === "status") return { stdout: "" };
    if (file === "git" && args[0] === "rev-parse" && args[1] === "origin/main") return { stdout: `${EXACT_MAIN}\n` };
    if (file === "git" && args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${EXACT_FACILITY_HEAD}\n` };
    return exactMainExec(file, args);
  };
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot: fixture.root,
    operationRoot: fixture.operationRoot,
    execFileImpl: movedHeadExec,
    now: NOW,
  }), /exact facility repository preflight failed/u);
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).phase, "COLLECTION_STARTED");
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], {
    repositoryRoot: fixture.root,
    execFileImpl: movedHeadExec,
    now: NOW,
  }), /exact facility repository preflight failed/u);
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).phase, "COLLECTION_STARTED");
});

test("finalize COLLECTION_STARTED reconciliation persists completed observation binding", async (t) => {
  const fixture = await finalizeFixture(t); const journalPath = path.join(fixture.operationRoot, "journal.json"); const journal = JSON.parse(await readFile(journalPath, "utf8")); delete journal.completedObservation; journal.phase = "COLLECTION_STARTED"; await writeJson(journalPath, journal);
  await assert.rejects(main(["--phase", "finalize", "--operation-root", fixture.operationRoot], { repositoryRoot: fixture.root, now: NOW, execFileImpl: exactMainExec }), /prepared input identity mismatch/);
  const reconciled = JSON.parse(await readFile(journalPath, "utf8")); assert.equal(reconciled.phase, "COLLECTED"); assert.equal(reconciled.completedObservation.snapshotId, fixture.snapshot.snapshotId);
});

test("complete observation survives COLLECTED journal write failure as recoverable COLLECTION_STARTED", async (t) => {
  const fixture = await finalizeFixture(t); const journalPath = path.join(fixture.operationRoot, "journal.json"); const journal = JSON.parse(await readFile(journalPath, "utf8")); journal.phase = "COLLECTION_STARTED"; await writeJson(journalPath, journal);
  await assert.rejects(collectCurrentCapitalFacilityOperation({ repositoryRoot: fixture.root, operationRoot: fixture.operationRoot, now: NOW, execFileImpl: exactMainExec, journalWriteImpl: async () => { throw new Error("journal write failed"); } }), /journal write failed/);
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).phase, "COLLECTION_STARTED");
});

test("#3036 the release fixture is the pre-first-registration state however many facility sources the committed registry has registered", async (t) => {
  const root = await currentReleaseFixture(t);
  const [ledger, inventory] = await Promise.all([
    readFile(path.join(root, "tools/datapack/release/source-snapshots.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "tools/datapack/source-inventory.json"), "utf8").then(JSON.parse),
  ]);
  assert.deepEqual(ledger.filter(({ sourceId }) => sourceId === ESCALATOR_SOURCE_ID), []);
  const escalator = inventory.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID);
  assert.equal(escalator.accessibilityAdmissionEvidence, undefined);
  assert.equal(escalator.admissionEvidence.productionUseNoteKo, undefined);
  assert.ok(inventory.sources.find(({ id }) => id === STANDARD_SOURCE_ID).accessibilityAdmissionEvidence);
});

// #3036: 에스컬레이터 원천을 같은 operation으로 수집·게시·등록한다. 원천은 prepare가 정하고 journal이 들고 다닌다.
test("#3036 prepare names exactly one refreshed KRIC facility source and later phases read it from the journal", () => {
  const prepare = ["--phase", "prepare", "--operation-root", "/private/op", "--expected-main-sha", "a", "--expected-facility-head-sha", "b"];
  assert.throws(() => parseArgs(prepare), /KRIC facility source id is required/);
  for (const sourceId of [STANDARD_SOURCE_ID, ESCALATOR_SOURCE_ID]) assert.equal(parseArgs([...prepare, "--source-id", sourceId])["source-id"], sourceId);
  assert.throws(() => parseArgs([...prepare, "--source-id", "kric-station-escalator"]), /KRIC facility source is not refreshed by this operation: kric-station-escalator$/);
  for (const phase of [["--phase", "collect"], ["--phase", "finalize"], ["--phase", "recover-published", "--source-operation-root", "/private/source"]]) {
    assert.throws(() => parseArgs([...phase, "--operation-root", "/private/op", "--source-id", STANDARD_SOURCE_ID]), /operation arguments are invalid/, phase[1]);
  }
});

test("#3036 prepare records the source in the journal and refuses an unrefreshed source before creating the operation root", async (t) => {
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-source-id-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const refused = path.join(parent, "refused");
  await assert.rejects(prepareCurrentCapitalFacilityOperation({ sourceId: "kric-station-escalator", repositoryRoot, operationRoot: refused, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW }),
    /KRIC facility source is not refreshed by this operation: kric-station-escalator$/);
  await assert.rejects(readdir(refused), { code: "ENOENT" });
  const operationRoot = path.join(parent, "escalator");
  await prepareCurrentCapitalFacilityOperation({ sourceId: ESCALATOR_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).sourceId, ESCALATOR_SOURCE_ID);
});

test("#3036 collect asks the collector for the journal source and fails an observation of another source", async (t) => {
  const repositoryRoot = await currentReleaseFixture(t);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-source-collect-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: ESCALATOR_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  const plan = JSON.parse(await readFile(path.join(operationRoot, "plan.json"), "utf8"));
  const requested = [];
  await assert.rejects(collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec, now: NOW,
    collectImpl: async ({ sourceId }) => { requested.push(sourceId); return terminalObservationFor(plan); },
  }), /collected observation source mismatch/);
  assert.deepEqual(requested, [ESCALATOR_SOURCE_ID]);
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).phase, "COLLECTION_FAILED");
});

// 에스컬레이터 원천의 첫 정기 갱신을 실제 수집기(가짜 공급자)·게시기(가짜 OCI)·등록기로 끝까지 돌린다.
const ESCALATOR_ROW_FIELDS = ["dtlLoc", "exitNo", "grndDvNmFr", "grndDvNmTo", "lnCd", "railOprIsttCd", "runStinFlorFr", "runStinFlorTo", "stinCd", "updnDvNm"];
function escalatorProvider(plan) {
  const [present, blocked] = [...plan.stationLineProviderMappings].sort((left, right) => (left.providerStationId < right.providerStationId ? -1 : 1));
  const key = (operator, line, station) => [operator, line, station].join("/");
  return async (url) => {
    const tuple = key(url.searchParams.get("railOprIsttCd"), url.searchParams.get("lnCd"), url.searchParams.get("stinCd"));
    if (tuple === key(blocked.providerOperatorId, blocked.providerLineId, blocked.providerStationId)) {
      return { ok: true, status: 200, json: async () => ({ header: { resultCode: "03" }, body: [] }) };
    }
    const rows = tuple === key(present.providerOperatorId, present.providerLineId, present.providerStationId)
      ? [Object.fromEntries(ESCALATOR_ROW_FIELDS.map((field) => [field, url.searchParams.get(field) ?? (field === "dtlLoc" ? "1번 출구" : "1")]))]
      : [];
    return { ok: true, status: 200, json: async () => ({ header: { resultCode: "00" }, body: rows }) };
  };
}
function memoryOci() {
  const objects = new Map();
  return {
    objects,
    client: {
      async putObjectIfAbsent(key, bytes) { if (objects.has(key)) return false; objects.set(key, Buffer.from(bytes)); return true; },
      async readObject(key) { return objects.has(key) ? { exists: true, body: objects.get(key) } : { exists: false }; },
    },
  };
}

async function collectedEscalatorOperation(t, { beforePrepare = async () => {} } = {}) {
  const repositoryRoot = await currentReleaseFixture(t);
  await beforePrepare(repositoryRoot);
  const parent = await mkdtemp(path.join(tmpdir(), "facility-escalator-first-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const operationRoot = path.join(parent, "operation");
  await main(["--phase", "prepare", "--source-id", ESCALATOR_SOURCE_ID, "--operation-root", operationRoot, "--expected-main-sha", EXACT_MAIN, "--expected-facility-head-sha", EXACT_MAIN],
    { repositoryRoot, execFileImpl: exactMainExec, now: NOW });
  const plan = JSON.parse(await readFile(path.join(operationRoot, "plan.json"), "utf8"));
  const collected = await collectCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec, now: NOW,
    fetchImpl: escalatorProvider(plan), delayImpl: async () => {},
  });
  const oci = memoryOci();
  const finalizeAt = new Date(NOW.getTime() + 60_000);
  const finalize = () => main(["--phase", "finalize", "--operation-root", operationRoot], {
    repositoryRoot, now: finalizeAt, env: OCI_ENV, execFileImpl: exactMainExec,
    publishImpl: (options) => publishKricAccessibilityRawArtifact({ ...options, client: oci.client }),
  });
  const readJson = async (relative) => JSON.parse(await readFile(path.join(repositoryRoot, relative), "utf8"));
  return { repositoryRoot, operationRoot, plan, collected, oci, finalize, readJson };
}

test("#3036 the first escalator refresh collects, publishes under its own id and registers the first ledger row without touching the standard source", async (t) => {
  const { repositoryRoot, operationRoot, plan, collected, oci, finalize, readJson } = await collectedEscalatorOperation(t);
  const [ledgerBefore, inventoryBefore] = await Promise.all([readJson("tools/datapack/release/source-snapshots.json"), readJson("tools/datapack/source-inventory.json")]);
  assert.equal(ledgerBefore.some(({ sourceId }) => sourceId === ESCALATOR_SOURCE_ID), false);
  assert.equal(inventoryBefore.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID).accessibilityAdmissionEvidence, undefined);
  assert.equal(collected.requestCount, plan.counts.providerTupleCount);
  await finalize();

  const [ledger, inventory, governanceBytes, reviewBytes] = await Promise.all([
    readJson("tools/datapack/release/source-snapshots.json"), readJson("tools/datapack/source-inventory.json"),
    readFile(path.join(repositoryRoot, "tools/datapack/source-governance-policy.json")),
    readFile(path.join(REPOSITORY_ROOT, "tools/datapack/release/kric-station-escalator-detailed-review-admission.json")),
  ]);
  assert.deepEqual(ledger.slice(0, ledgerBefore.length), ledgerBefore);
  const [row, ...extra] = ledger.slice(ledgerBefore.length);
  assert.deepEqual(extra, []);
  assert.equal(row.sourceId, ESCALATOR_SOURCE_ID);
  assert.equal(row.previousSnapshotId, null);
  assert.equal("diffSummary" in row, false);
  assert.equal(row.coverageCount, plan.counts.providerTupleCount);
  assert.equal(row.rowCount, 1);
  assert.equal(row.adminReviewRecordHash, sha(reviewBytes));
  assert.equal(row.governancePolicySha256, sha(governanceBytes));
  assert.deepEqual([...oci.objects.keys()], [row.rawObjectUri.slice("oci://axvym6vk8g7i/easysubway-datapacks/".length)]);
  assert.match(row.rawObjectUri, /\/source-raw\/kric-station-escalator-detailed\//);
  assert.equal(validateLineage(ledger).headsBySource[ESCALATOR_SOURCE_ID], row.snapshotId);

  const source = inventory.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID);
  const snapshotBytes = await readFile(path.join(repositoryRoot, `tools/datapack/sources/${row.snapshotId}.json`));
  const snapshot = JSON.parse(snapshotBytes);
  assert.deepEqual(source.accessibilityAdmissionEvidence, {
    issue: 3036, decision: "APPROVED", productionUseAllowed: true, licenseEvidenceHash: source.admissionEvidence.licenseEvidenceHash,
    snapshotId: row.snapshotId, snapshotPath: `tools/datapack/sources/${row.snapshotId}.json`, capturedAt: snapshot.capturedAt,
    observedAt: snapshot.observedAt, freshUntil: snapshot.freshUntil, rawSha256: snapshot.rawSha256, contentSha256: snapshot.contentSha256,
    schemaFingerprint: snapshot.schemaFingerprint, snapshotFileSha256: sha(snapshotBytes), absenceEvidenceMode: "EXHAUSTIVE_LIST_WITH_UNVERIFIED_EVIDENCE_BLOCKED",
  });
  assert.equal(source.requiredForProductionPack, false);
  // 자동 갱신 PR 게이트가 이 원천에 허용하는 필드 안에서만 바뀐다(관측일이 staged 날짜와 같으면 날짜 필드는 그대로다).
  const before = inventoryBefore.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID);
  const changedFields = [...new Set([...Object.keys(before), ...Object.keys(source)])].filter((field) => JSON.stringify(before[field]) !== JSON.stringify(source[field])).sort();
  const owned = REFRESH_STAGES["kric-facility-refresh"].owned[ESCALATOR_SOURCE_ID];
  assert.deepEqual(changedFields.filter((field) => !owned.includes(field)), []);
  assert.ok(changedFields.includes("accessibilityAdmissionEvidence") && changedFields.includes("admissionEvidence"));
  const unchanged = (sources) => sources.filter(({ id }) => id !== ESCALATOR_SOURCE_ID);
  assert.deepEqual(unchanged(inventory.sources), unchanged(inventoryBefore.sources));
  assert.equal(JSON.parse(await readFile(path.join(operationRoot, "journal.json"), "utf8")).phase, "FINALIZED");

  // 등록 뒤 journal을 쓰기 전에 죽은 run을 다시 돌려도 등록이 한 번만 일어난다.
  const journalPath = path.join(operationRoot, "journal.json");
  const finalized = JSON.parse(await readFile(journalPath, "utf8"));
  await writeJson(journalPath, { ...finalized, phase: "FINALIZE_STARTED", completedStages: { published: finalized.completedStages.published }, finalizedAt: undefined });
  await finalize();
  assert.deepEqual(await readJson("tools/datapack/release/source-snapshots.json"), ledger);
  assert.deepEqual(await readJson("tools/datapack/source-inventory.json"), inventory);
});

// 첫 등록 경로의 각 결속 항을 하나씩 어긴다. 등록은 실패하고 원장·inventory는 그대로다.
test("#3036 the first escalator registration refuses each broken review or lineage binding and leaves the registries untouched", async (t) => {
  const REVIEW = "tools/datapack/release/kric-station-escalator-detailed-review-admission.json";
  const editJson = async (root, relative, mutate) => {
    const target = path.join(root, relative); const value = JSON.parse(await readFile(target, "utf8")); mutate(value); await writeJson(target, value);
  };
  const editEscalator = (mutate) => (root) => editJson(root, "tools/datapack/source-inventory.json", (inventory) => mutate(inventory.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID)));
  const editReview = (mutate) => async (root) => {
    await editJson(root, REVIEW, mutate);
    const reviewSha = sha(await readFile(path.join(root, REVIEW)));
    await editEscalator((source) => { source.admissionEvidence.adminReviewRecordHash = reviewSha; })(root);
  };
  const cases = [
    ["review bytes differ from the recorded hash", (root) => editJson(root, REVIEW, (review) => { review.scope = "OTHER"; }), /KRIC first registration review binding is invalid/],
    ["review names another source", editReview((review) => { review.sourceId = STANDARD_SOURCE_ID; }), /KRIC first registration review binding is invalid/],
    ["review is not approved", editReview((review) => { review.decision = "REJECTED"; }), /KRIC first registration review binding is invalid/],
    ["admission is not approved", editEscalator((source) => { source.admissionEvidence.decision = "REJECTED"; }), /KRIC first registration review binding is invalid/],
    ["review approver differs", editReview((review) => { review.approvedBy = "someone-else"; }), /KRIC first registration review binding is invalid/],
    ["review approval time differs", editReview((review) => { review.approvedAt = "2026-10-22T00:00:00+09:00"; }), /KRIC first registration review binding is invalid/],
    ["review license differs", editReview((review) => { review.licenseEvidenceHash = "0".repeat(64); }), /KRIC first registration review binding is invalid/],
    ["review path is missing", editEscalator((source) => { delete source.admissionEvidence.adminReviewRecordPath; }), /KRIC first registration review path is required/],
  ];
  for (const [term, tamper, pattern] of cases) {
    const operation = await collectedEscalatorOperation(t, { beforePrepare: tamper });
    const [ledger, inventory] = await Promise.all([operation.readJson("tools/datapack/release/source-snapshots.json"), operation.readJson("tools/datapack/source-inventory.json")]);
    await assert.rejects(operation.finalize(), pattern, term);
    assert.deepEqual(await operation.readJson("tools/datapack/release/source-snapshots.json"), ledger, term);
    assert.deepEqual(await operation.readJson("tools/datapack/source-inventory.json"), inventory, term);
  }
});

test("#3036 collection preflight refuses an unregistered facility source that already has a ledger row", async (t) => {
  const cases = [
    ["unregistered escalator with a ledger row", async (root) => {
      const target = path.join(root, "tools/datapack/release/source-snapshots.json"); const ledger = JSON.parse(await readFile(target, "utf8"));
      const standardHead = ledger.find(({ snapshotId }) => snapshotId === validateLineage(ledger).headsBySource[STANDARD_SOURCE_ID]);
      const { diffSummary: _diff, ...row } = structuredClone(standardHead);
      ledger.push({ ...row, sourceId: ESCALATOR_SOURCE_ID, snapshotId: `${ESCALATOR_SOURCE_ID}-20261001T000000000Z`, previousSnapshotId: null });
      await writeJson(target, ledger);
    }, /KRIC facility first registration state is invalid: kric-station-escalator-detailed/],
  ];
  for (const [term, tamper, pattern] of cases) {
    const repositoryRoot = await currentReleaseFixture(t);
    const parent = await mkdtemp(path.join(tmpdir(), "facility-escalator-preflight-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const operationRoot = path.join(parent, "operation");
    await tamper(repositoryRoot);
    await prepareCurrentCapitalFacilityOperation({ sourceId: ESCALATOR_SOURCE_ID, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    let calls = 0;
    await assert.rejects(collectCurrentCapitalFacilityOperation({
      repositoryRoot, operationRoot, serviceKey: "test", env: OCI_ENV, execFileImpl: exactMainExec, now: NOW,
      collectImpl: async () => { calls += 1; throw new Error("provider must not be called"); },
    }), pattern, term);
    assert.equal(calls, 0, term);
  }
});

// 복구는 같은 원천의 게시만 옮긴다. 다른 원천으로 준비한 target이면 아무것도 쓰지 않고 실패한다.
test("#3036 published recovery refuses a target prepared for another facility source before any copy", async (t) => {
  const { source } = await publishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-recovery-source-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));
  const targetRoot = path.join(targetParent, "operation");
  await prepareCurrentCapitalFacilityOperation({ sourceId: ESCALATOR_SOURCE_ID, repositoryRoot, operationRoot: targetRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
  await assert.rejects(recoverPublishedCurrentCapitalFacilityOperation({
    repositoryRoot, operationRoot: targetRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW,
  }), /published recovery source identity mismatch/);
  const journal = JSON.parse(await readFile(path.join(targetRoot, "journal.json"), "utf8"));
  assert.deepEqual([journal.phase, journal.sourceId], ["PREPARED", ESCALATOR_SOURCE_ID]);
  await assert.rejects(readFile(path.join(targetRoot, "receipt.json")), /ENOENT/u);
});

// 수집 사전 검사 뒤 등록 전에 원장이 바뀌어도 등록기가 첫 등록 상태를 스스로 다시 판정한다.
test("#3036 the registrar refuses a first registration when the ledger gained a head for the source after preflight", async (t) => {
  const { repositoryRoot, operationRoot, oci, readJson } = await collectedEscalatorOperation(t);
  const ledgerPath = path.join(repositoryRoot, "tools/datapack/release/source-snapshots.json");
  let registrations = 0;
  const registerImpl = async (options) => {
    registrations += 1;
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    const standardHead = ledger.find(({ snapshotId }) => snapshotId === validateLineage(ledger).headsBySource[STANDARD_SOURCE_ID]);
    const { diffSummary: _diff, ...row } = structuredClone(standardHead);
    ledger.push({ ...row, sourceId: ESCALATOR_SOURCE_ID, snapshotId: `${ESCALATOR_SOURCE_ID}-20261001T000000000Z`, previousSnapshotId: null });
    await writeJson(ledgerPath, ledger);
    const { registerKricStandardAccessibilitySnapshot } = await import("./register-kric-standard-accessibility-snapshot.mjs");
    return registerKricStandardAccessibilitySnapshot(options);
  };
  const inventoryBefore = await readJson("tools/datapack/source-inventory.json");
  await assert.rejects(main(["--phase", "finalize", "--operation-root", operationRoot], {
    repositoryRoot, now: new Date(NOW.getTime() + 60_000), env: OCI_ENV, execFileImpl: exactMainExec, registerImpl,
    publishImpl: (options) => publishKricAccessibilityRawArtifact({ ...options, client: oci.client }),
  }), /source snapshot lineage is missing/);
  assert.equal(registrations, 1);
  assert.deepEqual(await readJson("tools/datapack/source-inventory.json"), inventoryBefore);
});

// #3036 이전 journal은 sourceId 키가 없다. 그때는 표준 원천만 갱신했으므로 키가 없을 때만 표준으로 읽고, 있는 값은 그대로 검증한다.
test("#3036 a retained journal without a sourceId is read as the standard source, and any present sourceId is judged as written", async (t) => {
  const { source, journalPath, journal } = await publishedRecoveryFixture(t);
  const repositoryRoot = await currentReleaseFixture(t);
  const targetParent = await mkdtemp(path.join(tmpdir(), "facility-legacy-journal-"));
  t.after(() => rm(targetParent, { recursive: true, force: true }));
  const prepare = async (name, sourceId) => {
    const operationRoot = path.join(targetParent, name);
    await prepareCurrentCapitalFacilityOperation({ sourceId, repositoryRoot, operationRoot, expectedMainSha: EXACT_MAIN, expectedFacilityHeadSha: EXACT_MAIN, execFileImpl: exactMainExec, now: NOW });
    return operationRoot;
  };
  const recover = (operationRoot) => recoverPublishedCurrentCapitalFacilityOperation({ repositoryRoot, operationRoot, sourceOperationRoot: source.operationRoot, execFileImpl: exactMainExec, now: NOW });
  const writeSourceJournal = async (sourceId) => {
    const { sourceId: _dropped, ...legacy } = journal;
    await writeJson(journalPath, sourceId === undefined ? legacy : { ...legacy, sourceId });
  };
  const escalatorTarget = await prepare("escalator-target", ESCALATOR_SOURCE_ID);
  const standardTarget = await prepare("standard-target", STANDARD_SOURCE_ID);

  await writeSourceJournal(undefined);
  await assert.rejects(recover(escalatorTarget), /published recovery source identity mismatch/);
  for (const sourceId of ["kric-station-escalator", "", null, 7]) {
    await writeSourceJournal(sourceId);
    await assert.rejects(recover(standardTarget), /published recovery source identity mismatch/, JSON.stringify(sourceId));
  }
  await writeSourceJournal(ESCALATOR_SOURCE_ID);
  await assert.rejects(recover(standardTarget), /published recovery source identity mismatch/);
  for (const root of [escalatorTarget, standardTarget]) {
    assert.equal(JSON.parse(await readFile(path.join(root, "journal.json"), "utf8")).phase, "PREPARED");
  }

  await writeSourceJournal(undefined);
  assert.deepEqual(await recover(standardTarget), { snapshotId: source.snapshot.snapshotId, status: "RECOVERED_PUBLISHED" });
  const recovered = JSON.parse(await readFile(path.join(standardTarget, "journal.json"), "utf8"));
  assert.deepEqual([recovered.phase, recovered.sourceId], ["FINALIZE_STARTED", STANDARD_SOURCE_ID]);
});

test("#3036 a second escalator refresh on an already-registered source links previousSnapshotId and records diffSummary", async (t) => {
  const { repositoryRoot, operationRoot, plan, oci, finalize, readJson } = await collectedEscalatorOperation(t);
  await finalize();
  const firstLedger = await readJson("tools/datapack/release/source-snapshots.json");
  const firstRow = firstLedger.at(-1);
  assert.equal(firstRow.sourceId, ESCALATOR_SOURCE_ID);
  assert.equal(firstRow.previousSnapshotId, null);

  const secondOperationRoot = path.join(path.dirname(operationRoot), "second-operation");
  const secondNow = new Date(NOW.getTime() + 120_000);
  await main(
    ["--phase", "prepare", "--source-id", ESCALATOR_SOURCE_ID, "--operation-root", secondOperationRoot, "--expected-main-sha", EXACT_MAIN, "--expected-facility-head-sha", EXACT_MAIN],
    { repositoryRoot, execFileImpl: exactMainExec, now: secondNow },
  );
  await collectCurrentCapitalFacilityOperation({
    repositoryRoot,
    operationRoot: secondOperationRoot,
    serviceKey: "test",
    env: OCI_ENV,
    execFileImpl: exactMainExec,
    now: secondNow,
    fetchImpl: escalatorProvider(plan),
    delayImpl: async () => {},
  });
  await main(["--phase", "finalize", "--operation-root", secondOperationRoot], {
    repositoryRoot,
    now: new Date(secondNow.getTime() + 60_000),
    env: OCI_ENV,
    execFileImpl: exactMainExec,
    publishImpl: (options) => publishKricAccessibilityRawArtifact({ ...options, client: oci.client }),
  });

  const [secondLedger, secondInventory] = await Promise.all([
    readJson("tools/datapack/release/source-snapshots.json"),
    readJson("tools/datapack/source-inventory.json"),
  ]);
  assert.equal(secondLedger.length, firstLedger.length + 1);
  const secondRow = secondLedger.at(-1);
  assert.equal(secondRow.sourceId, ESCALATOR_SOURCE_ID);
  assert.equal(secondRow.previousSnapshotId, firstRow.snapshotId);
  assert.deepEqual(secondRow.diffSummary, buildSnapshotDiff(firstRow, secondRow));
  assert.equal(validateLineage(secondLedger).headsBySource[ESCALATOR_SOURCE_ID], secondRow.snapshotId);
  assert.equal(
    secondInventory.sources.find(({ id }) => id === ESCALATOR_SOURCE_ID).accessibilityAdmissionEvidence.snapshotId,
    secondRow.snapshotId,
  );
});
