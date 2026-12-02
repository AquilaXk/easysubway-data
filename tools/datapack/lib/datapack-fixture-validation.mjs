import { usesLocalPlaceholderHost } from "../production-url-policy.mjs";
import {
  stagedPackPath,
  validatePackIdentity,
  validatePackUrl,
  validatePackUrlMatchesStagedPath,
} from "./manifest-validation.mjs";
import {
  compareStrings,
  isAbsoluteHttpsWithHost,
  requiredString,
  requiredStringArray,
  routeGraphNetworkEdges,
  schemaVersionNumber,
  validatedItxStationCatalogEvidence,
} from "./datapack-value-validators.mjs";

const productionMinimumTableRowNames = [
  "stations",
  "station_lines",
  "network_edges",
  "facilities",
  "station_facility_evidence",
];

export function validateFixture(fixture) {
  if (!fixture || typeof fixture !== "object") {
    throw new Error("fixture must be an object");
  }
  if (!fixture.manifest || typeof fixture.manifest !== "object" || Array.isArray(fixture.manifest)) {
    throw new Error("fixture manifest must be an object");
  }
  if (
    fixture.manifest.manifestVersion !== undefined &&
    fixture.manifest.manifestVersion !== 1 &&
    fixture.manifest.manifestVersion !== 2
  ) {
    throw new Error("manifest.manifestVersion must be 1 or 2");
  }
  if (!Number.isInteger(fixture.manifest?.ttlSeconds) || fixture.manifest.ttlSeconds <= 0) {
    throw new Error("manifest ttlSeconds must be a positive integer");
  }
  if (!Array.isArray(fixture.packs) || fixture.packs.length === 0) {
    throw new Error("fixture packs must be a non-empty array");
  }
  validateCoverageLineOperatorScopes(fixture.coverageLineOperatorScopes, fixture.packs);
  for (const pack of fixture.packs) {
    validateCoverageLineOperatorScopes(pack.coverageLineOperatorScopes, [pack]);
  }
  validateCoverageLineOperatorScopeAlignment(fixture);
  const packIdentities = new Set(
    fixture.packs.map((pack) => `${pack.id ?? ""}@${pack.version ?? ""}`),
  );
  if (fixture.manifest.activePack !== undefined) {
    validatePackIdentity(fixture.manifest.activePack, "manifest.activePack");
    const activePackIdentity = `${fixture.manifest.activePack.id}@${fixture.manifest.activePack.version}`;
    if (!packIdentities.has(activePackIdentity)) {
      throw new Error("manifest.activePack must match one of fixture packs");
    }
  }
  if (fixture.manifest.emergencyOverride !== undefined) {
    validatePackIdentity(fixture.manifest.emergencyOverride, "manifest.emergencyOverride");
    requiredString(fixture.manifest.emergencyOverride.reason, "manifest.emergencyOverride.reason");
  }
  for (const pack of fixture.packs) {
    validatePackIdentity(pack, "pack");
    validateRouteServiceAdmission(pack);
    const artifactKind = pack.artifactKind ?? "fixture";
    if (artifactKind !== "fixture" && artifactKind !== "production") {
      throw new Error("pack.artifactKind must be fixture or production");
    }
    schemaVersionNumber(pack.schemaVersion, "pack.schemaVersion");
    const validatedPackUrl = pack.url ?? stagedPackPath(pack);
    requiredString(validatedPackUrl, "pack.url");
    validatePackUrl(validatedPackUrl, "pack.url");
    validatePackUrlMatchesStagedPath(validatedPackUrl, pack, "pack.url");
    if (artifactKind === "production" && !isAbsoluteHttpsWithHost(pack.url)) {
      throw new Error("production pack url must be an absolute HTTPS URL");
    }
    if (artifactKind === "production" && usesLocalPlaceholderHost(pack.url)) {
      throw new Error("production pack url must not use a local placeholder host");
    }
    validateSourceInventory(pack.sourceInventory, artifactKind);
    if (pack.routeRegressionScope !== undefined) {
      validateRouteRegressionScope(pack.routeRegressionScope);
    }
    validateRepresentativeRouteRegressions(pack.representativeRouteRegressions, pack.routeRegressionScope);
    if (!Array.isArray(pack.requiredTables) || pack.requiredTables.length === 0) {
      throw new Error(`${pack.id} requiredTables must be a non-empty array`);
    }
    validateMinimumTableRows(pack, artifactKind);
  }
}

function validateRouteServiceAdmission(pack) {
  if ((pack.routeServiceArtifactEvidence ?? []).length !== 0) {
    throw new Error("routeServiceArtifactEvidence input is legacy; build recreates it from the verified current station catalog identity");
  }
  const itxRowCount = [
    ...(pack.transitTrips ?? []),
    ...(pack.networkEdges ?? []),
  ].filter(({ serviceClass }) => serviceClass === "ITX_CHEONGCHUN").length;
  if (itxRowCount > 0 && !validatedItxStationCatalogEvidence.has(pack)) {
    throw new Error("ITX_CHEONGCHUN rows require a verified current station catalog identity");
  }
}

function validateCoverageLineOperatorScopes(scopes, packs) {
  if (scopes === undefined) {
    return;
  }
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("coverageLineOperatorScopes must be a non-empty array");
  }
  const lineIds = new Set(packs.flatMap((pack) => (pack.lines ?? []).map((line) => line.id)));
  const operatorIds = new Set(packs.flatMap((pack) => (pack.operators ?? []).map((operator) => operator.id)));
  const keys = new Set();
  for (const scope of scopes) {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
      throw new Error("coverageLineOperatorScopes[] must be an object");
    }
    const regionId = requiredString(scope.regionId, "coverageLineOperatorScopes[].regionId");
    const operatorId = requiredString(scope.operatorId, "coverageLineOperatorScopes[].operatorId");
    const lineId = requiredString(scope.lineId, "coverageLineOperatorScopes[].lineId");
    if (!operatorIds.has(operatorId)) {
      throw new Error(`coverageLineOperatorScopes contains undefined operator: ${operatorId}`);
    }
    if (!lineIds.has(lineId)) {
      throw new Error(`coverageLineOperatorScopes contains undefined line: ${lineId}`);
    }
    const key = `${regionId}:${operatorId}:${lineId}`;
    if (keys.has(key)) {
      throw new Error(`duplicate coverageLineOperatorScope: ${key}`);
    }
    keys.add(key);
  }
}

function validateCoverageLineOperatorScopeAlignment(fixture) {
  if (fixture.coverageLineOperatorScopes === undefined) {
    if (fixture.coverageLineOperatorScopeSemantics !== undefined) {
      throw new Error("coverageLineOperatorScopeSemantics requires top-level coverageLineOperatorScopes");
    }
    return;
  }
  if (fixture.coverageLineOperatorScopeSemantics !== "UNION_OF_PACK_SCOPES") {
    throw new Error("top-level coverageLineOperatorScopes must declare UNION_OF_PACK_SCOPES semantics");
  }
  const fixtureKeys = [...new Set(
    fixture.coverageLineOperatorScopes
      .map(({ regionId, operatorId, lineId }) => `${regionId}:${operatorId}:${lineId}`),
  )].sort(compareStrings);
  const packKeys = [...new Set(
    fixture.packs
      .flatMap((pack) => pack.coverageLineOperatorScopes ?? [])
      .map(({ regionId, operatorId, lineId }) => `${regionId}:${operatorId}:${lineId}`),
  )].sort(compareStrings);
  if (JSON.stringify(fixtureKeys) !== JSON.stringify(packKeys)) {
    throw new Error("fixture coverageLineOperatorScopes must equal the union of pack coverageLineOperatorScopes");
  }
}

function validateMinimumTableRows(pack, artifactKind) {
  if (pack.minimumTableRows !== undefined) {
    if (!pack.minimumTableRows || typeof pack.minimumTableRows !== "object" || Array.isArray(pack.minimumTableRows)) {
      throw new Error(`${pack.id} minimumTableRows must be an object`);
    }
    for (const [tableName, minimumRows] of Object.entries(pack.minimumTableRows)) {
      validateTableName(tableName);
      if (!Number.isInteger(minimumRows) || minimumRows < 0) {
        throw new Error(`${pack.id} minimumTableRows entry must be a non-negative integer`);
      }
    }
  }
  if (artifactKind !== "production") {
    return;
  }
  if (!hasProductionMinimumTableRows(pack.minimumTableRows)) {
    throw new Error(
      "production minimumTableRows must define positive stations, station_lines, network_edges, facilities, and station_facility_evidence",
    );
  }
  const actualRowsByTable = {
    stations: pack.stations?.length ?? 0,
    station_lines: pack.stationLines?.length ?? 0,
    network_edges: routeGraphNetworkEdges(pack).length,
    facilities: pack.facilities?.length ?? 0,
    station_facility_evidence: pack.stationFacilityEvidence?.length ?? 0,
  };
  for (const tableName of productionMinimumTableRowNames) {
    if (actualRowsByTable[tableName] < pack.minimumTableRows[tableName]) {
      throw new Error(
        `production ${tableName} rows ${actualRowsByTable[tableName]} are below minimumTableRows ${pack.minimumTableRows[tableName]}`,
      );
    }
  }
}

function hasProductionMinimumTableRows(minimumTableRows) {
  return (
    minimumTableRows &&
    typeof minimumTableRows === "object" &&
    !Array.isArray(minimumTableRows) &&
    productionMinimumTableRowNames.every((tableName) => Number.isInteger(minimumTableRows[tableName]) && minimumTableRows[tableName] > 0)
  );
}

function validateTableName(value) {
  const tableName = requiredString(value, "tableName");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
    throw new Error(`invalid table name: ${tableName}`);
  }
}

function validateRepresentativeRouteRegressions(routes, scope = null) {
  const requiredPatterns =
    !scope && Array.isArray(routes) && routes.length === 0
      ? new Set()
      : requiredRepresentativeRoutePatterns(scope);
  if (!Array.isArray(routes) || (requiredPatterns.size > 0 && routes.length === 0)) {
    throw new Error("pack.representativeRouteRegressions must be a non-empty array");
  }
  const seenPatterns = new Set();
  for (const route of routes) {
    requiredString(route.id, "representativeRouteRegressions.id");
    const pattern = requiredString(route.pattern, "representativeRouteRegressions.pattern");
    if (!requiredPatterns.has(pattern)) {
      throw new Error("representativeRouteRegressions.pattern is invalid");
    }
    seenPatterns.add(pattern);
    requiredString(route.fromNodeId, "representativeRouteRegressions.fromNodeId");
    requiredString(route.toNodeId, "representativeRouteRegressions.toNodeId");
    if (!Array.isArray(route.requiredEdgeIds) || route.requiredEdgeIds.length === 0) {
      throw new Error("representativeRouteRegressions.requiredEdgeIds must be a non-empty array");
    }
    for (const edgeId of route.requiredEdgeIds) {
      requiredString(edgeId, "representativeRouteRegressions.requiredEdgeIds");
    }
  }
  for (const pattern of requiredPatterns) {
    if (!seenPatterns.has(pattern)) {
      throw new Error(`representativeRouteRegressions missing required pattern: ${pattern}`);
    }
  }
}

function validateRouteRegressionScope(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    throw new Error("routeRegressionScope must be an object");
  }
  const mode = requiredString(scope.mode, "routeRegressionScope.mode");
  if (mode !== "DIRECT_ONLY") {
    throw new Error("routeRegressionScope.mode is invalid");
  }
  if (!Array.isArray(scope.excludedPatterns)) {
    throw new Error("routeRegressionScope.excludedPatterns must be an array");
  }
  for (const pattern of scope.excludedPatterns) {
    requiredString(pattern, "routeRegressionScope.excludedPatterns");
  }
  requiredString(scope.claim, "routeRegressionScope.claim");
}

function requiredRepresentativeRoutePatterns(scope = null) {
  if (scope?.mode === "DIRECT_ONLY") {
    return new Set(["DIRECT"]);
  }
  return new Set(["DIRECT", "TRANSFER", "MULTI_TRANSFER", "LOOP_BRANCH", "EXPRESS_LOCAL"]);
}

function validateSourceInventory(sourceInventory, artifactKind) {
  if (!Array.isArray(sourceInventory) || sourceInventory.length === 0) {
    throw new Error("pack.sourceInventory must be a non-empty array");
  }
  for (const source of sourceInventory) {
    requiredString(source.id, "sourceInventory.id");
    requiredString(source.owner, "sourceInventory.owner");
    requiredString(source.url, "sourceInventory.url");
    requiredString(source.license, "sourceInventory.license");
    const licenseStatus = requiredString(source.licenseStatus, "sourceInventory.licenseStatus");
    if (typeof source.redistributionAllowed !== "boolean") {
      throw new Error("sourceInventory.redistributionAllowed must be a boolean");
    }
    requiredString(source.updateFrequency, "sourceInventory.updateFrequency");
    requiredString(source.updatedAt, "sourceInventory.updatedAt");
    if (!Array.isArray(source.fields) || source.fields.length === 0) {
      throw new Error("sourceInventory.fields must be a non-empty array");
    }
    for (const field of source.fields) {
      requiredString(field, "sourceInventory.fields");
    }
    if (artifactKind === "production" || source.coverageScope !== undefined) {
      validateSourceInventoryCoverageScope(
        source.coverageScope,
        artifactKind === "production" ? "production sourceInventory.coverageScope" : "sourceInventory.coverageScope",
      );
    }
    if (artifactKind === "production") {
      if (licenseStatus !== "redistributable" || source.redistributionAllowed !== true) {
        throw new Error("production sourceInventory must be redistributable");
      }
      if (!isAbsoluteHttpsWithHost(source.url)) {
        throw new Error("production sourceInventory.url must be HTTPS");
      }
      if (usesLocalPlaceholderHost(source.url)) {
        throw new Error("production sourceInventory.url must not use a local placeholder host");
      }
    }
  }
}

function validateSourceInventoryCoverageScope(coverageScope, label) {
  if (!coverageScope || typeof coverageScope !== "object" || Array.isArray(coverageScope)) {
    throw new Error(`${label} must be an object`);
  }
  requiredStringArray(coverageScope.regionIds, `${label}.regionIds`);
  requiredStringArray(coverageScope.operatorIds, `${label}.operatorIds`);
  requiredStringArray(coverageScope.sourceDomains, `${label}.sourceDomains`);
  if (coverageScope.lineIds !== undefined) {
    const lineIds = requiredStringArray(coverageScope.lineIds, `${label}.lineIds`);
    if (new Set(lineIds).size !== lineIds.length) {
      throw new Error(`${label}.lineIds must not contain duplicates`);
    }
  }
}
