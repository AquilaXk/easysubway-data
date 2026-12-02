import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../lib/hash.mjs";
import {
  CAPITAL_MAP_LINE_IDS,
  normalizeStationName,
} from "../collect-capital-route-topology.mjs";
import { loadCapitalRouteTopologySnapshot } from "../apply-capital-route-topology-to-bundled-pack.mjs";
import {
  requireCurrentIncheonStationCodeDerivations,
  validateIncheonStationInfoSnapshot,
} from "../collect-incheon-station-info.mjs";
import { incheonStationInfoPackSource } from "../materialize-incheon-station-info.mjs";
import { canonicalJson } from "./manifest-validation.mjs";
import { isCapitalRouteTopologySnapshotId } from "./capital-route-topology-snapshot-id.mjs";
import { isReviewedAccessibilityEdge } from "./datapack-freshness-evaluator.mjs";
import {
  assertExactKeys,
  candidateBuildNow,
  compareStrings,
  lineIdsForNodes,
  requiredString,
  requiredUtcDateString,
  sha256HexString,
} from "./datapack-value-validators.mjs";

export const incheonTopologyLineIds = Object.freeze([
  "line-42b5805f3b5a",
  "line-98718184f016",
]);

export function validateSourceSeparatedCurrentTopology({ capitalTopology, incheonSnapshot }) {
  const capital = loadCapitalRouteTopologySnapshot(capitalTopology);
  const incheon = validateIncheonStationInfoSnapshot(incheonSnapshot);
  const capitalLineIds = capital.lines.map(({ lineId }) => lineId);
  const expectedCapitalLineIds = CAPITAL_MAP_LINE_IDS.filter(
    (lineId) => !incheonTopologyLineIds.includes(lineId),
  );
  const expectedCapitalLineIdSet = new Set(expectedCapitalLineIds);
  if (new Set(capitalLineIds).size !== capitalLineIds.length
    || capitalLineIds.length !== expectedCapitalLineIds.length
    || capitalLineIds.some((lineId) => !expectedCapitalLineIdSet.has(lineId))) {
    if (capitalLineIds.some((lineId) => incheonTopologyLineIds.includes(lineId))) {
      throw new Error("topology line ownership overlap");
    }
    throw new Error("capital topology ownership is invalid");
  }
  if (JSON.stringify(incheon.topologyLineIds) !== JSON.stringify(incheonTopologyLineIds)
    || incheon.edgeCount !== 116
    || incheon.edges.some(({ lineId }) => !incheonTopologyLineIds.includes(lineId))) {
    throw new Error("Incheon topology ownership is invalid");
  }
  return {
    capitalLineCount: capital.lineCount,
    incheonLineIds: [...incheonTopologyLineIds],
    incheonEdgeCount: incheon.edgeCount,
  };
}

export function admittedIncheonTopologyEvidence({
  sourceInventory,
  snapshot,
  snapshotBytes,
  now = candidateBuildNow(),
  requireFresh = true,
}) {
  if (typeof requireFresh !== "boolean") {
    throw new TypeError("Incheon topology admission inputs are invalid");
  }
  const incheon = validateIncheonStationInfoSnapshot(snapshot);
  if (requireFresh) requireCurrentIncheonStationCodeDerivations(incheon);
  if (!Buffer.isBuffer(snapshotBytes)
    || !snapshotBytes.equals(Buffer.from(`${JSON.stringify(snapshot)}\n`))
    || !(now instanceof Date)
    || Number.isNaN(now.getTime())) {
    throw new TypeError("Incheon topology admission inputs are invalid");
  }
  const sources = sourceInventory?.sources?.filter(({ id }) => id === "incheon-transit-station-info") ?? [];
  if (sourceInventory?.schemaVersion !== 1
    || sourceInventory.artifactKind !== "production-source-inventory"
    || sources.length !== 1) {
    throw new Error("Incheon topology source inventory identity is invalid");
  }
  const source = sources[0];
  const topology = source.topologyAdmissionEvidence;
  const membership = source.membershipAdmissionEvidence;
  const routeMap = source.routeMapAdmissionEvidence;
  if (source.productionUseAllowed !== true
    || source.license?.redistributionAllowed !== true
    || topology?.materializer !== "tools/datapack/materialize-incheon-station-info.mjs"
    || topology.verificationTest !== "tools/datapack/materialize-incheon-station-info.test.mjs"
    || topology.snapshotId !== routeMap?.snapshotId
    || topology.snapshotPath !== routeMap.snapshotPath
    || topology.snapshotId !== membership?.snapshotId
    || topology.capturedAt !== incheon.capturedAt
    || topology.freshUntil !== incheon.freshUntil
    || topology.stationCount !== 60
    || topology.edgeCount !== incheon.edgeCount
    || topology.rawSha256 !== incheon.rawSha256
    || topology.contentSha256 !== incheon.contentSha256
    || membership.membershipSourceId !== incheon.sourceId
    || membership.membershipSourceRawSha256 !== incheon.rawSha256
    || membership.membershipSourceSnapshotSha256 !== incheon.scopeSha256
    || routeMap.snapshotSha256 !== sha256(snapshotBytes)
    || routeMap.rawSha256 !== incheon.rawSha256
    || routeMap.positionsSha256 !== incheon.positionsSha256
    || routeMap.topologySourceId !== incheon.sourceId
    || routeMap.topologySnapshotId !== topology.snapshotId
    || routeMap.topologyContentSha256 !== incheon.contentSha256
    || JSON.stringify(incheon.topologyLineIds) !== JSON.stringify(incheonTopologyLineIds)
    || JSON.stringify(source.coverageScope?.lineIds) !== JSON.stringify([
      ...incheonTopologyLineIds,
      "line-15b3b8a93259",
    ])) {
    throw new Error("Incheon topology admission identity mismatch");
  }
  const capturedAt = requiredUtcDateString(topology.capturedAt, "Incheon topology capturedAt");
  const freshUntil = requiredUtcDateString(topology.freshUntil, "Incheon topology freshUntil");
  if (Date.parse(capturedAt) > now.getTime()) {
    throw new Error("Incheon topology admission is future-dated");
  }
  if (requireFresh && Date.parse(freshUntil) <= now.getTime()) {
    throw new Error("Incheon topology admission is stale");
  }
  return {
    source: structuredClone(source),
    snapshotId: topology.snapshotId,
    verifiedAt: capturedAt,
    freshUntil,
    contentSha256: topology.contentSha256,
  };
}

function incheonStationAliasMap(pack, stationLineKeys) {
  const aliases = new Map();
  const stationIds = new Set((pack.stations ?? []).map(({ id }) => id));
  for (const row of pack.stationAliases ?? []) {
    if (typeof row?.alias !== "string" || !row.alias.startsWith("station-")
      || typeof row.stationId !== "string" || !stationIds.has(row.stationId)
      || row.alias === row.stationId || row.normalizedAlias !== row.alias) {
      continue;
    }
    const targets = aliases.get(row.alias) ?? [];
    targets.push(row.stationId);
    aliases.set(row.alias, targets);
  }
  return (stationId, lineId) => {
    if (stationLineKeys.has(`${stationId}:${lineId}`)) return stationId;
    const targets = (aliases.get(stationId) ?? [])
      .filter((target) => stationLineKeys.has(`${target}:${lineId}`));
    if (targets.length !== 1) {
      throw new Error(`Incheon topology station alias mismatch: ${stationId}:${lineId}`);
    }
    return targets[0];
  };
}

export function hasNetworkEdgeFixtureProvenance(edge) {
  return [edge.sourceId, edge.sourceSnapshotId, edge.providerRecordHash,
    edge.evidenceHash, edge.lastFieldVerifiedAt, edge.lastVerifiedAt, edge.verifiedAt].some(Boolean)
    || edge.fieldProvenance !== undefined
    || ![undefined, "UNKNOWN"].includes(edge.provenanceKind)
    || ![undefined, "UNKNOWN"].includes(edge.verificationStatus);
}

export function validateProductionIncheonNetworkEdgeFixture(pack, expectedIncheonEdges) {
  if (!Array.isArray(pack?.networkEdges) || !Array.isArray(expectedIncheonEdges)) {
    throw new TypeError("production Incheon network edge fixture inputs are invalid");
  }
  const expectedById = new Map(expectedIncheonEdges.map((edge) => [edge.id, edge]));
  if (expectedById.size !== expectedIncheonEdges.length) {
    throw new Error("production Incheon network edge expectation is invalid");
  }
  const incheonTopologyLineIds = new Set(expectedIncheonEdges.map(({ fromNodeId }) =>
    fromNodeId.split(":").at(-1)));
  const actualTopologyEdges = pack.networkEdges.filter((edge) => {
    const fromLineId = String(edge.fromNodeId ?? "").split(":").at(-1);
    const toLineId = String(edge.toNodeId ?? "").split(":").at(-1);
    return edge.edgeType === "RIDE"
      && edge.servicePattern === "LOCAL"
      && (edge.serviceClass ?? "SUBWAY") === "SUBWAY"
      && fromLineId === toLineId
      && incheonTopologyLineIds.has(fromLineId);
  });
  const actualIncheonEdges = pack.networkEdges.filter(({ id }) => expectedById.has(id));
  if (actualTopologyEdges.length !== expectedIncheonEdges.length
    || actualTopologyEdges.some(({ id }) => !expectedById.has(id))
    || actualIncheonEdges.length !== expectedIncheonEdges.length
    || new Set(actualIncheonEdges.map(({ id }) => id)).size !== actualIncheonEdges.length
    || actualIncheonEdges.some((edge) => !isDeepStrictEqual(edge, expectedById.get(edge.id)))) {
    throw new Error("production Incheon network edge fixture does not match pinned admission");
  }
  if (pack.networkEdges.some((edge) => !isReviewedAccessibilityEdge(edge, pack)
    && hasNetworkEdgeFixtureProvenance(edge)
    && !expectedById.has(edge.id))) {
    throw new Error("production network edge fixture must not contain provenance");
  }
}

export function projectIncheonNetworkEdges(pack, snapshot, admission) {
  const incheon = validateIncheonStationInfoSnapshot(snapshot);
  if (typeof admission?.snapshotId !== "string"
    || admission.contentSha256 !== incheon.contentSha256
    || admission.source?.id !== incheon.sourceId
    || admission.source.topologyAdmissionEvidence?.snapshotId !== admission.snapshotId
    || admission.verifiedAt !== incheon.capturedAt
    || admission.freshUntil !== incheon.freshUntil) {
    throw new Error("Incheon topology admission does not match snapshot");
  }
  if (!Array.isArray(pack?.stationLines)) {
    throw new TypeError("Incheon topology requires pack stationLines");
  }
  const stationLineKeys = new Set(pack.stationLines.map(({ stationId, lineId }) => `${stationId}:${lineId}`));
  const resolveStationId = incheonStationAliasMap(pack, stationLineKeys);
  const generated = incheon.edges.map((sourceEdge) => {
    const fromStationId = resolveStationId(sourceEdge.fromStationId, sourceEdge.lineId);
    const toStationId = resolveStationId(sourceEdge.toStationId, sourceEdge.lineId);
    const edge = {
      id: `edge-${sourceEdge.lineId}-${fromStationId}-${toStationId}`,
      fromNodeId: `${fromStationId}:${sourceEdge.lineId}`,
      toNodeId: `${toStationId}:${sourceEdge.lineId}`,
      durationSeconds: sourceEdge.durationSeconds,
      distanceMeters: sourceEdge.distanceMeters,
      edgeType: "RIDE",
      servicePattern: "LOCAL",
      serviceClass: "SUBWAY",
      includesStairs: false,
      stairAccessState: "UNKNOWN",
      accessibilityStatus: "UNKNOWN",
      reliabilityScore: 100,
      facilityId: null,
      sourceId: incheon.sourceId,
      sourceSnapshotId: admission.snapshotId,
      providerRecordHash: sha256(Buffer.from(canonicalJson(sourceEdge))),
      provenanceKind: "OFFICIAL_SOURCE",
      verificationStatus: "VERIFIED",
      lastVerifiedAt: admission.verifiedAt,
      evidenceHash: incheon.edgesSha256,
      fieldProvenance: {
        duration_seconds: { derivationKind: "GENERATED" },
        distance_meters: { derivationKind: "GENERATED" },
      },
    };
    return edge;
  });
  if (generated.length !== 116 || new Set(generated.map(({ id }) => id)).size !== 116) {
    throw new Error("Incheon topology generated edge set is invalid");
  }
  return generated;
}

export function materializeIncheonNetworkEdges(pack, snapshot, admission) {
  if (!Array.isArray(pack?.networkEdges) || !Array.isArray(pack.sourceInventory)) {
    throw new TypeError("Incheon topology requires pack networkEdges and sourceInventory");
  }
  const incheon = validateIncheonStationInfoSnapshot(snapshot);
  const generated = projectIncheonNetworkEdges(pack, snapshot, admission);
  const lineIds = new Set(incheonTopologyLineIds);
  const retained = pack.networkEdges.filter((edge) => {
    const fromLineId = String(edge.fromNodeId ?? "").split(":").at(-1);
    const toLineId = String(edge.toNodeId ?? "").split(":").at(-1);
    return !(edge.edgeType === "RIDE"
      && edge.servicePattern === "LOCAL"
      && (edge.serviceClass ?? "SUBWAY") === "SUBWAY"
      && fromLineId === toLineId
      && lineIds.has(fromLineId));
  });
  const retainedIds = new Set(retained.map(({ id }) => id));
  if (generated.some(({ id }) => retainedIds.has(id))) {
    throw new Error("Incheon topology edge identity overlaps unrelated edge");
  }
  pack.networkEdges = [...retained, ...generated];

  const source = admission.source;
  const packSource = incheonStationInfoPackSource(source, incheon);
  const existingSources = pack.sourceInventory.filter(({ id }) => id === source.id);
  if (existingSources.length === 0) pack.sourceInventory.push(packSource);
  else if (existingSources.length !== 1 || JSON.stringify(existingSources[0]) !== JSON.stringify(packSource)) {
    throw new Error("Incheon topology pack source inventory mismatch");
  }
  return { snapshotId: admission.snapshotId, edgeCount: generated.length };
}

export function normalizeUnverifiedNetworkEdgeStates(pack) {
  for (const edge of [...(pack.networkEdges ?? []), ...(pack.outOfStationTransferLinks ?? [])]) {
    if (edge.verificationStatus !== "VERIFIED") {
      if (!(isReviewedAccessibilityEdge(edge, pack) && edge.accessibilityStatus === "NO_OFFICIAL_FEED")) {
        edge.accessibilityStatus = "UNKNOWN";
      }
      edge.stairAccessState = "UNKNOWN";
    }
  }
}

export function materializeCapitalTopologySource(pack, topology, admissions) {
  const lineIds = topology.lines.map(({ lineId }) => lineId).filter((lineId) => admissions.has(lineId));
  const lineIdSet = new Set(lineIds);
  const source = {
    id: topology.sourceId,
    owner: "국가철도공단·국토교통부",
    url: topology.license?.evidenceUrl,
    license: topology.license?.attribution,
    licenseStatus: "redistributable",
    redistributionAllowed: topology.license?.redistributionAllowed === true,
    updateFrequency: "snapshot-on-change",
    updatedAt: [...admissions.values()].map(({ verifiedAt }) => verifiedAt).sort(compareStrings).at(-1),
    fields: [...topology.fieldsProvided],
    coverageScope: {
      regionIds: ["capital"],
      operatorIds: [...new Set([
        ...(pack.lines ?? [])
          .filter(({ id }) => lineIdSet.has(id))
          .map(({ operatorId }) => operatorId),
        ...(pack.coverageLineOperatorScopes ?? [])
          .filter(({ lineId }) => lineIdSet.has(lineId))
          .map(({ operatorId }) => operatorId),
      ])].sort(compareStrings),
      lineIds,
      sourceDomains: ["route_graph_topology"],
    },
  };
  if (!Array.isArray(pack.sourceInventory)) {
    throw new TypeError("network edge evidence requires pack.sourceInventory");
  }
  const existing = pack.sourceInventory.find(({ id }) => id === source.id);
  if (existing == null) pack.sourceInventory.push(source);
  else if (JSON.stringify(existing) !== JSON.stringify(source)) {
    throw new Error("capital topology pack source inventory mismatch");
  }
}

export function admittedCapitalLineEvidence(
  sourceInventory,
  topology,
  snapshotId,
  reviewedAt,
  now = candidateBuildNow(),
  requireFresh = true,
) {
  if (sourceInventory?.schemaVersion !== 1
    || sourceInventory.artifactKind !== "production-source-inventory"
    || !Array.isArray(sourceInventory.sources)) {
    throw new Error("network edge source inventory identity is invalid");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError("capital topology admission validation time is invalid");
  }
  const requiredReviewedAt = requiredUtcDateString(reviewedAt, "capital topology reviewedAt");
  const topologyLines = new Set(topology.lines.map(({ lineId }) => lineId));
  const admissions = new Map();
  for (const source of sourceInventory.sources.filter(({ routeMapAdmissionEvidence }) =>
    routeMapAdmissionEvidence?.topologySourceId === topology.sourceId)) {
    const evidence = source.routeMapAdmissionEvidence;
    const current = evidence.currentTopologyAdmission;
    const admission = current ?? evidence;
    if (current != null) {
      assertExactKeys(current, [
        "schemaVersion", "artifactKind", "issue", "status", "topologySnapshotId",
        "topologyContentSha256", "positionSnapshotSha256", "reviewedAt", "freshUntil",
        "topologyLineages",
      ], `${source.id}.routeMapAdmissionEvidence.currentTopologyAdmission`);
      if (current.schemaVersion !== 1
        || current.artifactKind !== "capital-route-map-current-topology-admission"
        || current.issue !== 2776
        || current.status !== "ADMITTED"
        || current.positionSnapshotSha256 !== sha256HexString(
          evidence.currentLayoutAdmission?.snapshotSha256 ?? evidence.snapshotSha256,
          `${source.id}.routeMapAdmissionEvidence.snapshotSha256`,
        )
        || current.reviewedAt !== requiredReviewedAt) {
        throw new Error(`capital current topology admission identity mismatch: ${source.id}`);
      }
    }
    if (admission.topologySnapshotId !== snapshotId
      || admission.topologyContentSha256 !== topology.contentSha256
      || !Array.isArray(admission.topologyLineages)
      || admission.topologyLineages.length === 0) {
      throw new Error(
        `capital ${current == null ? "" : "current "}topology admission identity mismatch: ${source.id}`,
      );
    }
    const capturedAt = requiredUtcDateString(
      current?.reviewedAt ?? evidence.capturedAt,
      `${source.id}.routeMapAdmissionEvidence.${current == null ? "capturedAt" : "currentTopologyAdmission.reviewedAt"}`,
    );
    const freshUntil = requiredUtcDateString(
      admission.freshUntil,
      `${source.id}.routeMapAdmissionEvidence.${current == null ? "freshUntil" : "currentTopologyAdmission.freshUntil"}`,
    );
    if (Date.parse(capturedAt) > Date.parse(requiredReviewedAt) || Date.parse(capturedAt) > now.getTime()) {
      throw new Error(`capital topology admission is future-dated: ${source.id}`);
    }
    if (requireFresh && Date.parse(freshUntil) <= now.getTime()) {
      throw new Error(`capital ${current == null ? "topology admission" : "current topology admission"} is stale: ${source.id}`);
    }
    for (const lineage of admission.topologyLineages) {
      if (current != null) {
        assertExactKeys(
          lineage,
          ["sourceId", "snapshotId", "contentSha256", "lineId"],
          `${source.id}.routeMapAdmissionEvidence.currentTopologyAdmission.topologyLineages`,
        );
      }
      const lineId = requiredCapitalLineAdmission(source, evidence, lineage, topology, snapshotId, topologyLines);
      const previous = admissions.get(lineId);
      if (previous == null || Date.parse(capturedAt) > Date.parse(previous.verifiedAt)) {
        admissions.set(lineId, { verifiedAt: capturedAt, freshUntil });
      }
    }
  }
  if (admissions.size === 0) throw new Error("capital topology has no fresh admitted line evidence");
  for (const [lineId, admission] of admissions) {
    admissions.set(lineId, { ...admission, verifiedAt: requiredReviewedAt });
  }
  return admissions;
}

function requiredCapitalLineAdmission(source, evidence, lineage, topology, snapshotId, topologyLines) {
  const lineId = requiredString(lineage.lineId, `${source.id}.routeMapAdmissionEvidence.topologyLineages.lineId`);
  if (lineage.sourceId !== topology.sourceId
    || lineage.snapshotId !== snapshotId
    || lineage.contentSha256 !== topology.contentSha256
    || !topologyLines.has(lineId)
    || !evidence.lineIds?.includes(lineId)) {
    throw new Error(`capital topology line admission mismatch: ${source.id}:${lineId}`);
  }
  return lineId;
}

const capitalStationAliases = Object.freeze({
  능길: "신길온천",
  김포공항역: "김포공항",
  부천종합운동장역: "부천종합운동장",
});

function capitalStationName(value) {
  const normalized = normalizeStationName(value);
  return capitalStationAliases[normalized] ?? normalized;
}

function capitalStationIdsByLine(pack) {
  const stations = new Map((pack.stations ?? []).map((station) => [station.id, station]));
  const result = new Map();
  for (const membership of pack.stationLines ?? []) {
    const station = stations.get(membership.stationId);
    if (station == null) throw new Error(`station_lines references missing station: ${membership.stationId}`);
    const key = `${membership.lineId}\0${capitalStationName(station.nameKo)}`;
    const ids = result.get(key) ?? [];
    ids.push(station.id);
    result.set(key, ids);
  }
  return result;
}

function requiredCapitalStationId(stationIds, lineId, stationName) {
  const ids = stationIds.get(`${lineId}\0${capitalStationName(stationName)}`) ?? [];
  if (ids.length !== 1) throw new Error(`capital topology station projection mismatch: ${lineId}:${stationName}`);
  return ids[0];
}

function capitalTopologyCoreEdge(stationIds, lineId, sourceEdge) {
  const fromStationId = requiredCapitalStationId(
    stationIds,
    lineId,
    sourceEdge.fromStationName,
  );
  const toStationId = requiredCapitalStationId(
    stationIds,
    lineId,
    sourceEdge.toStationName,
  );
  return {
    id: `edge-${lineId}-${fromStationId}-${toStationId}`,
    fromNodeId: `${fromStationId}:${lineId}`,
    toNodeId: `${toStationId}:${lineId}`,
    durationSeconds: sourceEdge.durationSeconds,
    distanceMeters: sourceEdge.distanceMeters,
    edgeType: "RIDE",
    servicePattern: "LOCAL",
    serviceClass: "SUBWAY",
  };
}

export function projectCapitalTopologyIntoCanonicalFixture(
  fixture,
  topology,
  topologySnapshotId,
  admissions,
) {
  const packs = fixture?.packs?.filter(({ id }) => id === "capital") ?? [];
  if (fixture?.manifest?.channel !== "production"
    || packs.length !== 1
    || packs[0].artifactKind !== "production"
    || !Array.isArray(packs[0].networkEdges)
    || !Array.isArray(packs[0].stations)
    || !Array.isArray(packs[0].stationLines)
    || !Array.isArray(topology?.lines)
    || topology.sourceId !== "capital-route-topology"
    || !isCapitalRouteTopologySnapshotId(topologySnapshotId)
    || !(admissions instanceof Map)) {
    throw new Error("capital topology canonical fixture is invalid");
  }
  const pack = packs[0];
  const stationIds = capitalStationIdsByLine(pack);
  const lineIds = new Set(topology.lines.map(({ lineId }) => lineId));
  const projected = [];
  const projectedIds = new Set();
  for (const line of topology.lines) {
    if (typeof line?.lineId !== "string" || line.lineId.length === 0
      || !Array.isArray(line.edges) || line.edgeCount !== line.edges.length) {
      throw new Error("capital topology canonical fixture projection is invalid");
    }
    const admission = admissions.get(line.lineId);
    if (admission == null
      || requiredUtcDateString(admission.verifiedAt, "capital topology edge lastVerifiedAt")
        !== topology.capturedAt
      || requiredUtcDateString(admission.freshUntil, "capital topology edge freshUntil")
        !== topology.freshUntil) {
      throw new Error(`capital topology line admission mismatch: ${line.lineId}`);
    }
    for (const sourceEdge of line.edges) {
      const core = capitalTopologyCoreEdge(stationIds, line.lineId, sourceEdge);
      if (projectedIds.has(core.id)) {
        throw new Error(`capital topology duplicate fixture edge: ${core.id}`);
      }
      projectedIds.add(core.id);
      projected.push({
        ...core,
        includesStairs: false,
        stairAccessState: "UNKNOWN",
        accessibilityStatus: "UNKNOWN",
        reliabilityScore: 100,
        facilityId: null,
      });
    }
  }
  if (admissions.size !== topology.lines.length) {
    throw new Error("capital topology admission line set mismatch");
  }
  const retained = pack.networkEdges.filter((edge) => !(edge.edgeType === "RIDE"
    && edge.servicePattern === "LOCAL"
    && (edge.serviceClass ?? "SUBWAY") === "SUBWAY"
    && lineIdsForNodes([edge.fromNodeId, edge.toNodeId]).some((lineId) => lineIds.has(lineId))));
  pack.networkEdges = [...retained, ...projected]
    .sort((left, right) => compareStrings(left.id, right.id));
  return { edgeCount: projected.length, contentSha256: topology.contentSha256 };
}

export function applyCapitalNetworkEdgeEvidence(pack, topology, snapshotId, admissions) {
  const stationIds = capitalStationIdsByLine(pack);
  const edges = new Map((pack.networkEdges ?? []).map((edge) => [edge.id, edge]));
  const admittedLineIds = new Set(topology.lines.map(({ lineId }) => lineId).filter((lineId) => admissions.has(lineId)));
  const expectedEdgeIds = new Set();
  for (const line of topology.lines.filter(({ lineId }) => admissions.has(lineId))) {
    const admission = admissions.get(line.lineId);
    if (line.edgeCount !== line.edges.length) throw new Error(`capital topology edge count mismatch: ${line.lineId}`);
    for (const sourceEdge of line.edges) {
      const expected = capitalTopologyCoreEdge(stationIds, line.lineId, sourceEdge);
      expectedEdgeIds.add(expected.id);
      const edge = edges.get(expected.id);
      if (edge == null || Object.entries(expected).some(([key, value]) => edge[key] !== value)) {
        throw new Error(`capital topology fixture projection mismatch: ${expected.id}`);
      }
      Object.assign(edge, {
        sourceId: topology.sourceId,
        sourceSnapshotId: snapshotId,
        providerRecordHash: sha256(Buffer.from(canonicalJson({ lineId: line.lineId, ...sourceEdge }))),
        provenanceKind: "OFFICIAL_SOURCE",
        verificationStatus: "VERIFIED",
        lastVerifiedAt: admission.verifiedAt,
        evidenceHash: line.contentSha256,
        fieldProvenance: {
          ...edge.fieldProvenance,
          ...(topology.fieldsProvided.includes("duration_seconds") ? {} : {
            duration_seconds: { derivationKind: "GENERATED" },
          }),
          ...(sourceEdge.distanceMeters === 0 ? {
            distance_meters: { derivationKind: "GENERATED" },
          } : {}),
        },
      });
    }
  }
  assertExactCapitalTopologyProjection(pack, admittedLineIds, expectedEdgeIds);
}

function assertExactCapitalTopologyProjection(pack, admittedLineIds, expectedEdgeIds) {
  const actualEdgeIds = (pack.networkEdges ?? [])
    .filter((edge) => edge.edgeType === "RIDE" && edge.servicePattern === "LOCAL" && (edge.serviceClass ?? "SUBWAY") === "SUBWAY"
      && lineIdsForNodes([edge.fromNodeId, edge.toNodeId]).some((lineId) => admittedLineIds.has(lineId)))
    .map(({ id }) => id);
  if (actualEdgeIds.length !== expectedEdgeIds.size || actualEdgeIds.some((id) => !expectedEdgeIds.has(id))) {
    throw new Error("capital topology fixture projection is not exact");
  }
}
