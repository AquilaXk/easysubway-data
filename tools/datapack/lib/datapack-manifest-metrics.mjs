import path from "node:path";
import { sha256 } from "../../lib/hash.mjs";
import { canonicalJson, stagedPackPath, withoutSignature } from "./manifest-validation.mjs";
import { rsaSha256Signature, signingPrivateKey } from "./manifest-signing.mjs";
import {
  normalizedAccessibilityStatus,
  requiredString,
  routeGraphNetworkEdges,
} from "./datapack-value-validators.mjs";

export function outputPathForPack(outputDir, packUrl, pack) {
  if (/^https:\/\//.test(packUrl)) {
    return path.join(outputDir, stagedPackPath(pack));
  }
  return path.join(outputDir, packUrl);
}

export function packSignature(pack) {
  if (pack.artifactKind === "production") {
    const canonical = productionSignaturePayload(pack);
    return {
      algorithm: pack.manifestVersion === 2 ? "rsa-sha256-pack-manifest-v2" : "rsa-sha256-pack-manifest-v1",
      value: rsaSha256Signature(signingPrivateKey(), canonical),
    };
  }
  return {
    algorithm: pack.manifestVersion === 2 ? "sha256-pack-manifest-v2" : "sha256-pack-manifest-v1",
    value: sha256(Buffer.from(fixtureSignaturePayload(pack))),
  };
}

export function manifestSignature(manifest, packs) {
  const hasProductionPack = packs.some((pack) => pack.artifactKind === "production");
  const canonical = canonicalJson(withoutSignature(manifest));
  if (hasProductionPack) {
    return {
      algorithm: "rsa-sha256-manifest-v2",
      value: rsaSha256Signature(signingPrivateKey(), canonical),
    };
  }
  return {
    algorithm: "sha256-manifest-v2",
    value: sha256(Buffer.from(canonical)),
  };
}

export function fixtureSignaturePayload(pack) {
  return `${pack.id}:${pack.version}:${pack.sha256}:${pack.sqliteSha256}:${pack.sizeBytes}`;
}

export function productionSignaturePayload(pack) {
  return `${fixtureSignaturePayload(pack)}:${canonicalProductionPackUrl(pack.url)}`;
}

export function representativeRouteRegressionSignature(pack) {
  if (pack.artifactKind === "production") {
    return {
      algorithm: "rsa-sha256-route-regression-v1",
      value: rsaSha256Signature(signingPrivateKey(), representativeRouteRegressionSignaturePayload(pack)),
    };
  }
  return {
    algorithm: "sha256-route-regression-v1",
    value: sha256(Buffer.from(representativeRouteRegressionSignaturePayload(pack))),
  };
}

export function representativeRouteRegressionSignaturePayload(pack) {
  const basePayload = `${fixtureSignaturePayload(pack)}:${representativeRouteRegressionPayload(pack.representativeRouteRegressions)}`;
  if (pack.artifactKind === "production") {
    return `${basePayload}:${canonicalProductionPackUrl(pack.url)}`;
  }
  return basePayload;
}

function representativeRouteRegressionPayload(routes) {
  return JSON.stringify(canonicalRepresentativeRouteRegressions(routes));
}

export function canonicalRepresentativeRouteRegressions(routes) {
  return routes.map((route) => ({
    id: requiredString(route.id, "representativeRouteRegressions.id"),
    pattern: requiredString(route.pattern, "representativeRouteRegressions.pattern"),
    fromNodeId: requiredString(route.fromNodeId, "representativeRouteRegressions.fromNodeId"),
    toNodeId: requiredString(route.toNodeId, "representativeRouteRegressions.toNodeId"),
    requiredEdgeIds: route.requiredEdgeIds.map((edgeId) =>
      requiredString(edgeId, "representativeRouteRegressions.requiredEdgeIds"),
    ),
  }));
}

export function canonicalRouteRegressionScope(scope) {
  return {
    mode: requiredString(scope.mode, "routeRegressionScope.mode"),
    excludedPatterns: Array.isArray(scope.excludedPatterns)
      ? scope.excludedPatterns.map((pattern) => requiredString(pattern, "routeRegressionScope.excludedPatterns"))
      : [],
    claim: requiredString(scope.claim, "routeRegressionScope.claim"),
  };
}

export function canonicalProductionPackUrl(packUrl) {
  return new URL(packUrl).toString();
}

export function regionalQualityMetrics(pack) {
  const stationIds = new Set((pack.stations ?? []).map((station) => station.id));
  const stationCount = stationIds.size;
  const stationLineKeys = new Set((pack.stationLines ?? []).map((row) => `${row.stationId}:${row.lineId}`));
  const coveredStationIds = new Set(
    (pack.facilities ?? [])
      .map((facility) => facility.stationId)
      .filter((stationId) => stationIds.has(stationId)),
  );
  const facilityEvidence = pack.stationFacilityEvidence ?? [];
  const facilityRows = pack.facilities ?? [];
  const facilityTypes = new Set([
    ...facilityEvidence.map((row) => row.facilityType),
    ...facilityRows.map((row) => row.type),
  ].filter(Boolean));
  const facilityDenominator = stationLineKeys.size * facilityTypes.size;
  const facilityEvidenceKeys = facilityEvidence.length > 0
    ? new Set(facilityEvidence.map((row) => `${row.stationId}:${row.lineId}:${row.facilityType}`))
    : facilityKeysFromRows(facilityRows, pack.stationLines ?? []);
  const facilityFreshnessRows = facilityEvidence.length > 0 ? facilityEvidence : facilityRows;
  const strictEligibleCount = facilityEvidence.filter((row) => row.strictRouteEligible === true).length;
  const operationalKnownCount = facilityFreshnessRows.filter((row) =>
    knownOperationalStatus(row.operationalStatus ?? row.status)
  ).length;
  const freshnessValidCount = facilityFreshnessRows.filter((row) => hasVerificationTimestamp(row)).length;
  const pathwayEdges = pack.stationPathwayEdges ?? [];
  const fieldVerifiedPathwayCount = pathwayEdges.filter((row) =>
    ["FIELD_SURVEY", "OPERATOR_CONFIRMED"].includes(String(row.provenanceKind ?? "").toUpperCase())
  ).length;
  const networkEdges = routeGraphNetworkEdges(pack);
  const edgeCount = networkEdges.length;
  const unknownAccessibilityCount = networkEdges.filter(
    (edge) => normalizedAccessibilityStatus(edge.accessibilityStatus, "networkEdges.accessibilityStatus") === "UNKNOWN",
  ).length;
  const unknownAccessibilityRatio = ratio(unknownAccessibilityCount, edgeCount);
  return {
    stationCount,
    facilityCoverageRatio: ratio(coveredStationIds.size, stationCount),
    requiredFacilityEvidenceCoverageRatio: ratio(facilityEvidenceKeys.size, facilityDenominator),
    strictRouteEligibleFacilityRatio: ratio(strictEligibleCount, facilityEvidence.length),
    operationalKnownRatio: ratio(operationalKnownCount, facilityFreshnessRows.length),
    freshnessValidRatio: ratio(freshnessValidCount, facilityFreshnessRows.length),
    fieldVerifiedPathwayRatio: ratio(fieldVerifiedPathwayCount, pathwayEdges.length),
    edgeCount,
    unknownAccessibilityRatio,
    unknownEdgeRatioByProfile: {
      wheelchair: unknownAccessibilityRatio,
      stroller: unknownAccessibilityRatio,
      lowMobility: unknownAccessibilityRatio,
    },
  };
}

function ratio(numerator, denominator) {
  return denominator === 0 ? 0 : Number((numerator / denominator).toFixed(4));
}

function facilityKeysFromRows(facilities, stationLines) {
  const lineIdsByStationId = new Map();
  for (const row of stationLines) {
    const lineIds = lineIdsByStationId.get(row.stationId) ?? [];
    lineIds.push(row.lineId);
    lineIdsByStationId.set(row.stationId, lineIds);
  }
  const keys = new Set();
  for (const facility of facilities) {
    for (const lineId of lineIdsByStationId.get(facility.stationId) ?? []) {
      keys.add(`${facility.stationId}:${lineId}:${facility.type}`);
    }
  }
  return keys;
}

function knownOperationalStatus(value) {
  const status = String(value ?? "").toUpperCase();
  return status !== "" && status !== "UNKNOWN";
}

function hasVerificationTimestamp(row) {
  return Boolean(row.verifiedAt ?? row.lastVerifiedAt ?? row.reviewedAt ?? row.updatedAt);
}
