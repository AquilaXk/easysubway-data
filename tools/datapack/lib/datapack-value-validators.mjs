export const compareStrings = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
export const validatedItxStationCatalogEvidence = new WeakMap();

export function transferValidatedItxStationCatalogEvidence(
  sourceFixture,
  replacementFixture,
  evidenceStore = validatedItxStationCatalogEvidence,
) {
  if (!Array.isArray(sourceFixture?.packs) || !Array.isArray(replacementFixture?.packs)
    || !(evidenceStore instanceof WeakMap)) {
    throw new Error("candidate fixture override ITX evidence input mismatch");
  }
  const replacements = new Map();
  for (const pack of replacementFixture.packs) {
    const key = `${pack.id}\u0000${pack.version}`;
    if (replacements.has(key)) {
      throw new Error("candidate fixture override pack identity duplicate");
    }
    replacements.set(key, pack);
  }
  for (const sourcePack of sourceFixture.packs) {
    const evidence = evidenceStore.get(sourcePack);
    if (evidence === undefined) continue;
    const replacementPack = replacements.get(`${sourcePack.id}\u0000${sourcePack.version}`);
    if (replacementPack === undefined) {
      throw new Error("candidate fixture override ITX pack identity mismatch");
    }
    evidenceStore.set(replacementPack, evidence);
  }
  return replacementFixture;
}

export function candidateBuildNow() {
  const value = process.env.EASYSUBWAY_DATAPACK_BUILD_NOW;
  return value ? new Date(requiredUtcDateString(value, "EASYSUBWAY_DATAPACK_BUILD_NOW")) : new Date();
}

export function lineIdsForNodes(nodeIds) {
  return [...new Set(nodeIds.map((nodeId) => String(nodeId).split(":")[1]).filter(Boolean))].sort(compareStrings);
}

export function routeGraphNetworkEdges(pack) {
  return [
    ...(pack.networkEdges ?? []),
    ...outOfStationTransferNetworkEdges(pack),
  ];
}

export function isAsymmetricTransferLink(link) {
  const slopeLevel = Number(link.slopeLevel ?? link.slope_level ?? 1);
  const elevationDiff = Number(link.elevationDifferenceMeters ?? link.elevation_difference_meters ?? 0);
  const hasElevationDifference = Boolean(link.hasElevationDifference || elevationDiff !== 0);
  return slopeLevel > 1 || hasElevationDifference;
}

export function outOfStationTransferNetworkEdges(pack) {
  const edges = [];
  for (const link of pack.outOfStationTransferLinks ?? []) {
    const asymmetric = isAsymmetricTransferLink(link);
    if (asymmetric && (link.bidirectional === true || link.bidirectional === 1)) {
      throw new Error(
        `asymmetric out-of-station transfer link must not be bidirectional: ${link.id} (slopeLevel: ${link.slopeLevel ?? link.slope_level ?? 1})`,
      );
    }
    const bidirectional = !asymmetric && (link.bidirectional === true || link.bidirectional === 1);
    edges.push(outOfStationTransferNetworkEdge({
      ...link,
      bidirectional,
    }));
    if (bidirectional) {
      edges.push(
        outOfStationTransferNetworkEdge({
          ...link,
          id: `${link.id}-reverse`,
          fromStationId: link.toStationId,
          fromLineId: link.toLineId,
          toStationId: link.fromStationId,
          toLineId: link.fromLineId,
          fromExitId: link.toExitId,
          toExitId: link.fromExitId,
          bidirectional: true,
        }),
      );
    }
  }
  return edges;
}

function outOfStationTransferNetworkEdge(link) {
  return {
    id: requiredString(link.id, "outOfStationTransferLinks.id"),
    fromNodeId: `${requiredString(link.fromStationId, "outOfStationTransferLinks.fromStationId")}:${requiredString(
      link.fromLineId,
      "outOfStationTransferLinks.fromLineId",
    )}`,
    toNodeId: `${requiredString(link.toStationId, "outOfStationTransferLinks.toStationId")}:${requiredString(
      link.toLineId,
      "outOfStationTransferLinks.toLineId",
    )}`,
    durationSeconds: link.durationSeconds ?? 0,
    distanceMeters: link.distanceMeters ?? 0,
    edgeType: "OUT_OF_STATION_TRANSFER",
    stairAccessState: link.stairAccessState ?? "UNKNOWN",
    accessibilityStatus: link.accessibilityStatus ?? "UNKNOWN",
    reliabilityScore: link.reliabilityScore ?? 100,
    sourceId: link.sourceId ?? "",
    sourceSnapshotId: link.sourceSnapshotId ?? "",
    providerRecordHash: link.providerRecordHash ?? "",
    provenanceKind: link.provenanceKind ?? "UNKNOWN",
    verificationStatus: link.verificationStatus ?? "UNKNOWN",
    lastVerifiedAt: link.lastFieldVerifiedAt ?? link.lastVerifiedAt,
    evidenceHash: link.evidenceHash ?? "",
  };
}

export function isAbsoluteHttpsWithHost(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "";
  } catch {
    return false;
  }
}

export function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`invalid argument: ${key ?? ""}`);
    }
    args[key.slice(2)] = value;
  }
  return args;
}

export function requireArg(args, name) {
  if (!args[name]) {
    throw new Error(`--${name} is required`);
  }
  return args[name];
}

export function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function sha256HexString(value, label) {
  const text = requiredString(value, label);
  if (!/^[a-f0-9]{64}$/i.test(text)) {
    throw new Error(`${label} must be a sha256 hex string`);
  }
  return text.toLowerCase();
}

export function requiredUtcDateString(value, label) {
  const rawValue = requiredString(value, label);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(rawValue)) {
    throw new Error(`${label} must include timezone offset`);
  }
  const parsed = new Date(rawValue);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${label} must be an ISO date-time`);
  }
  return rawValue;
}

export function optionalUtcDateString(value, label) {
  return value === undefined ? null : requiredUtcDateString(value, label);
}

export function optionalPositiveInteger(value, label) {
  return value === undefined ? null : requiredPositiveInteger(value, label);
}

export function buildPublishedAt() {
  return new Date().toISOString();
}

export function buildExpiresAt(rawPublishedAt) {
  const publishedAt = new Date(rawPublishedAt ?? buildPublishedAt());
  return new Date(publishedAt.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
}

export function defaultReleaseSequence() {
  const runNumber = Number(process.env.GITHUB_RUN_NUMBER);
  return Number.isInteger(runNumber) && runNumber > 0 ? runNumber : 1;
}

export function requiredStringArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty string array`);
  }
  return value.map((entry) => requiredString(entry, `${label}[]`));
}

export function normalizedAccessibilityStatus(value, label) {
  return requiredString(value ?? "UNKNOWN", label).toUpperCase();
}

export function requiredInteger(value, label) {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} must be an integer`);
  }
  return value;
}

export function requiredPositiveInteger(value, label) {
  const integer = requiredInteger(value, label);
  if (integer <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return integer;
}

export function requiredNonNegativeInteger(value, label) {
  const integer = requiredInteger(value, label);
  if (integer < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return integer;
}

export function officialOdFareQuoteValues(row, admission) {
  const label = "officialOdFareQuotes";
  const keys = [
    "originStationId",
    "destinationStationId",
    "sourceId",
    "snapshotId",
    "mappingLedgerHash",
    "gnrlCardFare",
    "gnrlCashFare",
    "yungCardFare",
    "yungCashFare",
    "childCardFare",
    "childCashFare",
  ];
  assertExactKeys(row, keys, label);
  if (admission?.decision !== "APPROVED") {
    throw new Error(`${label} requires an approved admission`);
  }
  const originStationId = requiredString(row.originStationId, `${label}.originStationId`);
  const destinationStationId = requiredString(row.destinationStationId, `${label}.destinationStationId`);
  if (originStationId === destinationStationId) {
    throw new Error(`${label} endpoints must be distinct`);
  }
  const sourceId = requiredString(row.sourceId, `${label}.sourceId`);
  const snapshotId = requiredString(row.snapshotId, `${label}.snapshotId`);
  const mappingLedgerHash = sha256HexString(row.mappingLedgerHash, `${label}.mappingLedgerHash`);
  if (sourceId !== admission.sourceId) throw new Error(`${label}.sourceId must match admission`);
  if (snapshotId !== admission.snapshotId) throw new Error(`${label}.snapshotId must match admission`);
  if (mappingLedgerHash !== admission.fareStationLineMappingLedgerHash) {
    throw new Error(`${label}.mappingLedgerHash must match admission`);
  }
  return [
    originStationId,
    destinationStationId,
    sourceId,
    snapshotId,
    mappingLedgerHash,
    requiredNonNegativeSafeInteger(row.gnrlCardFare, `${label}.gnrlCardFare`),
    requiredNonNegativeSafeInteger(row.gnrlCashFare, `${label}.gnrlCashFare`),
    requiredNonNegativeSafeInteger(row.yungCardFare, `${label}.yungCardFare`),
    requiredNonNegativeSafeInteger(row.yungCashFare, `${label}.yungCashFare`),
    requiredNonNegativeSafeInteger(row.childCardFare, `${label}.childCardFare`),
    requiredNonNegativeSafeInteger(row.childCashFare, `${label}.childCashFare`),
  ];
}

export function requiredNonNegativeSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function requiredPositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

export function assertExactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const expected = new Set(expectedKeys);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) throw new Error(`${label}.${key} is not allowed`);
  }
  for (const key of expected) {
    if (!(key in value)) throw new Error(`${label}.${key} is required`);
  }
}

export function optionalNonNegativeInteger(value, label) {
  return value === undefined || value === null ? null : requiredNonNegativeInteger(value, label);
}

export function canonicalFareAdditionalSteps(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return JSON.stringify(
    value.map((step, index) => {
      if (!step || typeof step !== "object" || Array.isArray(step)) {
        throw new Error(`${label}[${index}] must be an object`);
      }
      return {
        distanceMeters: requiredPositiveInteger(step.distanceMeters, `${label}[${index}].distanceMeters`),
        cardFare: requiredNonNegativeInteger(step.cardFare, `${label}[${index}].cardFare`),
        cashFare: requiredNonNegativeInteger(step.cashFare, `${label}[${index}].cashFare`),
      };
    }),
  );
}

export function canonicalLabelPolygon(value, label) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (!Array.isArray(value) || value.length < 3) {
    throw new Error(`${label} must be a polygon with at least three points`);
  }
  const polygon = value.map((point, index) => {
    if (!point || typeof point !== "object" || Array.isArray(point)) {
      throw new Error(`${label}[${index}] must be an object point`);
    }
    return {
      x: requiredNonNegativeFiniteNumber(point.x, `${label}[${index}].x`),
      y: requiredNonNegativeFiniteNumber(point.y, `${label}[${index}].y`),
    };
  });
  return JSON.stringify(polygon);
}

export function requiredNonNegativeFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  if (value < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return Math.round(value * 1000) / 1000;
}

export function optionalLatitude(value, label) {
  return optionalCoordinate(value, label, -90, 90);
}

export function optionalLongitude(value, label) {
  return optionalCoordinate(value, label, -180, 180);
}

export function optionalCoordinate(value, label, min, max) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return Math.round(value * 1000000) / 1000000;
}

export function serviceDate(value, label) {
  const text = requiredString(value, label);
  if (!/^\d{8}$/.test(text)) {
    throw new Error(`${label} must be YYYYMMDD`);
  }
  return text;
}

export function schemaVersionNumber(value, label) {
  const version = Number(requiredString(value, label));
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error(`${label} must be a positive integer string`);
  }
  return version;
}

export function boolFlag(value, label) {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean`);
  }
  return value ? 1 : 0;
}

export function timestamp(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const millis = Date.parse(value);
  if (Number.isNaN(millis)) {
    throw new Error(`invalid timestamp: ${value}`);
  }
  return Math.floor(millis / 1000);
}
