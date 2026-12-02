import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../lib/hash.mjs";
import { deriveFreshnessExpiresAt } from "../freshness-policy.mjs";
import { candidateBuildNow } from "./datapack-value-validators.mjs";

export const incheonAccessibilitySourceId = "incheon-transit-accessibility";

export function isReviewedAccessibilityEdge(edge, pack) {
  const nodeId = edge.edgeType === "ENTRY" ? edge.toNodeId : edge.fromNodeId;
  const [stationId, lineId] = String(nodeId ?? "").split(":");
  const probes = (pack?.stationFacilityEvidence ?? []).filter((row) =>
    row.stationId === stationId
    && row.lineId === lineId
    && row.facilityType === "ACCESSIBILITY_STATUS_PROBE"
    && row.sourceId === edge.sourceId
    && row.sourceSnapshotId === edge.sourceSnapshotId
    && row.providerRecordHash === edge.providerRecordHash);
  const probe = probes.length === 1 ? probes[0] : undefined;
  return edge.sourceId === "seoul-metro-accessibility"
    && ["ENTRY", "EXIT"].includes(edge.edgeType)
    && ["UNKNOWN", "NO_OFFICIAL_FEED"].includes(edge.accessibilityStatus)
    && (edge.accessibilityStatus !== "NO_OFFICIAL_FEED" || probe?.evidenceKind === "NOT_EXISTS")
    && edge.stairAccessState === "UNKNOWN"
    && edge.provenanceKind === "OFFICIAL_SOURCE"
    && edge.verificationStatus === "NOT_VERIFIED"
    && typeof edge.sourceSnapshotId === "string"
    && /^[0-9a-f]{64}$/.test(edge.providerRecordHash ?? "")
    && /^[0-9a-f]{64}$/.test(edge.evidenceHash ?? "")
    && Number.isFinite(Date.parse(edge.lastVerifiedAt))
    && probe?.evidenceHash === sha256(JSON.stringify({
      snapshotId: edge.sourceSnapshotId, stationId, lineId, providerRecordHash: edge.providerRecordHash,
    }))
    && edge.evidenceHash === sha256(JSON.stringify({
      edgeId: edge.id, sourceSnapshotId: edge.sourceSnapshotId, providerRecordHash: edge.providerRecordHash,
    }));
}

// #913: 시간표 원천의 신선도. 팩 expiresAt·서버 번들 freshUntil에 함께 반영한다.
// - spec이 인용한 시간표 정책 클래스 원장 행(KRIC 보관본·계획 시각표·station-lines·지역 시간표)
// - trip이 가리키는 원천 snapshot 중 원장 행이 없는 것(수도권·코레일 projection, 인천)은 inventory evidence의 수집 시각에
//   정책 클래스를 적용해 유도한다.
// trip이 가리키는 원천의 만료를 어느 쪽으로도 계산할 수 없거나 이미 만료됐으면 실패한다.
const TIMETABLE_SOURCE_CLASS_IDS = Object.freeze([
  "official_static_timetable_confirmation", "planned_timetable",
  "busan_timetable_observation", "daegu_timetable_observation", "daejeon_timetable_observation", "incheon_timetable_observation",
]);
const TIMETABLE_EVIDENCE_KEYS = Object.freeze(["capitalScheduleAdmissionEvidence", "korailScheduleAdmissionEvidence", "scheduleAdmissionEvidence"]);

export function productionTimetableFreshness({ packs, sourceSnapshots, inventory, freshnessPolicy, evaluationAt, now }) {
  if (!Array.isArray(packs) || !Array.isArray(sourceSnapshots) || !Array.isArray(inventory?.sources)
    || !Array.isArray(freshnessPolicy?.sourceClasses) || !(now instanceof Date) || Number.isNaN(now.valueOf())) {
    throw new Error("TIMETABLE_FRESHNESS_INPUT");
  }
  const classOf = new Map(freshnessPolicy.sourceClasses.flatMap((sourceClass) => (sourceClass.sourceIds ?? []).map((sourceId) => [sourceId, sourceClass])));
  const isTimetable = (sourceId) => TIMETABLE_SOURCE_CLASS_IDS.includes(classOf.get(sourceId)?.id);
  const entries = new Map();
  const add = (entry) => {
    if (!Number.isFinite(Date.parse(entry.freshnessExpiresAt)) || new Date(entry.freshnessExpiresAt).toISOString() !== entry.freshnessExpiresAt) {
      throw new Error(`TIMETABLE_FRESHNESS_UNRESOLVED: ${entry.sourceId} ${entry.sourceSnapshotId}`);
    }
    entries.set(`${entry.sourceId}\u0000${entry.sourceSnapshotId}`, entry);
  };
  const specRows = sourceSnapshots.filter(({ sourceId }) => isTimetable(sourceId));
  for (const row of specRows) {
    add({ sourceId: row.sourceId, sourceSnapshotId: row.snapshotId, freshnessExpiresAt: row.freshnessExpiresAt, basis: "buildSpec.sourceSnapshots" });
  }
  const tripSources = new Map();
  for (const trip of packs.flatMap((pack) => pack.transitTrips ?? [])) {
    tripSources.set(`${trip.sourceId}\u0000${trip.sourceSnapshotId ?? ""}`, { sourceId: trip.sourceId, sourceSnapshotId: trip.sourceSnapshotId });
  }
  for (const { sourceId, sourceSnapshotId } of tripSources.values()) {
    const spec = specRows.filter((row) => row.sourceId === sourceId && (sourceSnapshotId === undefined || row.snapshotId === sourceSnapshotId));
    if (spec.length === 1) continue;
    const source = inventory.sources.find(({ id }) => id === sourceId);
    const sourceClass = classOf.get(sourceId);
    const evidences = TIMETABLE_EVIDENCE_KEYS.map((key) => [key, source?.[key]])
      .filter(([, evidence]) => evidence && sourceSnapshotId !== undefined && evidence.snapshotId === sourceSnapshotId);
    if (!isTimetable(sourceId) || evidences.length !== 1 || typeof evidences[0][1][sourceClass.basisField] !== "string") {
      throw new Error(`TIMETABLE_FRESHNESS_UNRESOLVED: ${sourceId}${sourceSnapshotId === undefined ? "" : ` ${sourceSnapshotId}`}`);
    }
    const [key, evidence] = evidences[0];
    add({
      sourceId, sourceSnapshotId,
      freshnessExpiresAt: deriveFreshnessExpiresAt({ policy: freshnessPolicy, sourceClassId: sourceClass.id,
        basisAt: evidence[sourceClass.basisField], evaluationAt }),
      basis: `inventory.${key}`,
    });
  }
  const sources = [...entries.values()].sort((left, right) => (left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1
    : left.sourceSnapshotId < right.sourceSnapshotId ? -1 : left.sourceSnapshotId > right.sourceSnapshotId ? 1 : 0));
  for (const entry of sources) {
    if (Date.parse(entry.freshnessExpiresAt) <= now.valueOf()) {
      throw new Error(`TIMETABLE_FRESHNESS_EXPIRED: ${entry.sourceId} ${entry.sourceSnapshotId} ${entry.freshnessExpiresAt}`);
    }
  }
  // 리뷰 F2: 전국 production 팩에서 시간표 원천이 하나도 없으면 만료를 계산할 수 없으므로 실패한다.
  if (sources.length === 0) throw new Error("TIMETABLE_FRESHNESS_UNRESOLVED: no timetable sources");
  const freshUntil = new Date(Math.min(...sources.map(({ freshnessExpiresAt }) => Date.parse(freshnessExpiresAt)))).toISOString();
  return { freshUntil, sources };
}

/** 시간표 신선도를 계산하지 않는 범위와 사유. 발행 가능한 전국 production 빌드만 계산한다(null). */
export function timetableFreshnessSkipReason({ productionScopeId, productionPacks, validationOnly }) {
  if (productionScopeId !== "nationwide_routing_android_v1") return "NOT_NATIONWIDE_SCOPE";
  if (!Array.isArray(productionPacks) || productionPacks.length === 0) return "NO_PRODUCTION_PACK";
  if (validationOnly === true) return "VALIDATION_ONLY_BUILD";
  return null;
}

/** 네트워크(topology·ITX·접근성) 창과 시간표 창 중 이른 쪽을 팩 만료로 하고, 결정한 쪽을 남긴다. */
// 네트워크(topology·ITX·접근성) 창, 시간표 창, spec이 인용한 모든 원천의 정책 신선도(citedSources) 중 가장 이른 쪽을 팩 만료로 한다.
// #913 후속: citedSources는 서버 번들 FINAL의 원천 신선도 cutoff와 같은 계산(validateSourceSnapshotFreshness 결과)이다.
// 이 집합을 빼면 팩·번들 freshUntil이 인용 원천보다 늦어져 FINAL이 발행 단계에서 실패한다(seq126).
export function candidateArtifactFreshness({ networkFreshUntil, timetable, citedSources }) {
  const network = Date.parse(networkFreshUntil);
  if (!Number.isFinite(network)) throw new Error("candidate network freshUntil is invalid");
  if (!Array.isArray(citedSources) || citedSources.length === 0
    || citedSources.some(({ status, freshnessExpiresAt }) => status !== "FRESH" || !Number.isFinite(Date.parse(freshnessExpiresAt)))) {
    throw new Error("CITED_SOURCE_FRESHNESS_UNRESOLVED");
  }
  const citedMillis = Math.min(...citedSources.map(({ freshnessExpiresAt }) => Date.parse(freshnessExpiresAt)));
  const timetableMillis = timetable?.freshUntil == null ? Number.POSITIVE_INFINITY : Date.parse(timetable.freshUntil);
  const freshMillis = Math.min(network, timetableMillis, citedMillis);
  const decidedBy = [
    ...(network === freshMillis ? [{ kind: "network" }] : []),
    ...(timetable?.sources ?? []).filter(({ freshnessExpiresAt }) => Date.parse(freshnessExpiresAt) === freshMillis)
      .map(({ sourceId, sourceSnapshotId }) => ({ kind: "timetable", sourceId, sourceSnapshotId })),
    ...citedSources.filter(({ freshnessExpiresAt }) => Date.parse(freshnessExpiresAt) === freshMillis)
      .map(({ snapshotId, sourceClassId }) => ({ kind: "cited-source", sourceSnapshotId: snapshotId, sourceClassId })),
  ];
  return {
    freshUntil: new Date(freshMillis).toISOString(),
    networkFreshUntil: new Date(network).toISOString(),
    citedSourceFreshUntil: new Date(citedMillis).toISOString(),
    decidedBy,
    timetableSources: structuredClone(timetable?.sources ?? []),
  };
}

export function productionAccessibilityFreshUntil(
  packs,
  inventory,
  sourceSnapshots,
  now = candidateBuildNow(),
  { admittedAccessibilityEvidence = new Map() } = {},
) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("production accessibility validation time is invalid");
  }
  if (!(admittedAccessibilityEvidence instanceof Map)) {
    throw new TypeError("production accessibility evidence admissions are invalid");
  }
  const sources = new Map(inventory.sources.map((source) => [source.id, source]));
  const snapshots = new Map(sourceSnapshots.map((snapshot) => [snapshot.sourceId, snapshot]));
  const rows = packs.flatMap((pack) => [
    ...(pack.facilities ?? []),
    ...(pack.stationFacilityEvidence ?? []),
    ...(pack.networkEdges ?? []).filter(({ edgeType }) => ["ENTRY", "EXIT"].includes(edgeType)),
  ]).filter(({ sourceId }) => sourceId);
  const expires = rows.map((row) => {
    if (row.sourceId === incheonAccessibilitySourceId) {
      const admission = admittedAccessibilityEvidence.get(row.sourceId);
      const source = sources.get(row.sourceId);
      const registration = admission?.source?.registrationEvidence;
      const projection = snapshots.get(row.sourceId);
      if (admission?.source?.id !== row.sourceId
        || !isDeepStrictEqual(admission.source, source)
        || admission.source.requiredForProductionPack !== true
        || admission.source.productionUseAllowed !== true
        || admission.source.license?.redistributionAllowed !== true
        || registration?.sourceId !== row.sourceId
        || registration.snapshotId !== admission.snapshotId
        || registration.snapshotId !== row.sourceSnapshotId
        || registration.adminReviewRecordHash !== admission.source.admissionEvidence?.adminReviewRecordHash
        || !/^[a-f0-9]{64}$/u.test(registration.normalizedSchemaFingerprint ?? "")
        || !/^[a-f0-9]{64}$/u.test(registration.claimBindingsSha256 ?? "")
        || !/^[a-f0-9]{64}$/u.test(row.evidenceHash ?? "")
        || admission.evidenceHash !== row.evidenceHash
        || registration.contentSha256 !== row.evidenceHash
        || projection?.sourceId !== row.sourceId
        || projection.snapshotId !== admission.snapshotId
        || projection.rawObjectUri !== registration.rawObjectUri
        || projection.rawSha256 !== registration.rawObjectSha256
        || projection.schemaFingerprint !== registration.normalizedSchemaFingerprint
        || projection.adminReviewRecordHash !== registration.adminReviewRecordHash
        || projection.licenseStatus !== "PASS"
        || projection.redistributionAllowed !== true
        || projection.credentialRedacted !== true
        || projection.snapshotStatus !== "LOCKED"
        || !Number.isFinite(Date.parse(projection.freshnessExpiresAt))) {
        throw new Error(`production accessibility snapshot mismatch: ${row.sourceId}`);
      }
      if (Date.parse(projection.freshnessExpiresAt) <= now.getTime()) {
        throw new Error(`production accessibility snapshot is stale: ${row.sourceId}`);
      }
      return Date.parse(projection.freshnessExpiresAt);
    }
    const evidence = sources.get(row.sourceId)?.accessibilityAdmissionEvidence;
    if (!evidence || evidence.snapshotId !== row.sourceSnapshotId || !Number.isFinite(Date.parse(evidence.freshUntil))) {
      throw new Error(`production accessibility evidence mismatch: ${row.sourceId}`);
    }
    const snapshot = snapshots.get(row.sourceId);
    if (snapshot != null) {
      if (snapshot.snapshotId !== row.sourceSnapshotId
        || !Number.isFinite(Date.parse(snapshot.freshnessExpiresAt))) {
        throw new Error(`production accessibility snapshot mismatch: ${row.sourceId}`);
      }
      if (Date.parse(snapshot.freshnessExpiresAt) <= now.getTime()) {
        throw new Error(`production accessibility snapshot is stale: ${row.sourceId}`);
      }
      return Date.parse(snapshot.freshnessExpiresAt);
    }
    const admission = admittedAccessibilityEvidence.get(row.sourceId);
    const matchesEvidenceHash = admission?.evidenceHashes instanceof Set
      ? admission.evidenceHashes.has(row.evidenceHash)
      : admission?.evidenceHash === row.evidenceHash;
    if (admission?.source?.id !== row.sourceId
      || !isDeepStrictEqual(admission.source, sources.get(row.sourceId))
      || admission.source.requiredForProductionPack !== false
      || admission.source.productionUseAllowed !== true
      || admission.source.license?.redistributionAllowed !== true
      || admission.snapshotId !== row.sourceSnapshotId
      || !matchesEvidenceHash
      || admission.freshUntil !== evidence.freshUntil
      || !Number.isFinite(Date.parse(admission.freshUntil))) {
      throw new Error(`production accessibility snapshot mismatch: ${row.sourceId}`);
    }
    const hasLedgerFreshness = admission?.ledgerFreshnessExpiresAt !== undefined;
    if (hasLedgerFreshness && (typeof admission.ledgerFreshnessExpiresAt !== "string"
      || !Number.isFinite(Date.parse(admission.ledgerFreshnessExpiresAt))
      || Date.parse(admission.ledgerFreshnessExpiresAt) < Date.parse(admission.freshUntil))) {
      throw new Error(`production accessibility snapshot mismatch: ${row.sourceId}`);
    }
    const effectiveFreshUntil = hasLedgerFreshness ? admission.ledgerFreshnessExpiresAt : admission.freshUntil;
    if (Date.parse(effectiveFreshUntil) <= now.getTime()) {
      throw new Error(`production accessibility snapshot is stale: ${row.sourceId}`);
    }
    return Date.parse(effectiveFreshUntil);
  });
  if (expires.length === 0) throw new Error("production accessibility evidence is missing");
  return new Date(Math.min(...expires)).toISOString();
}
