import { codepointCompare } from "../../lib/codepoint-compare.mjs";
import { sha256 } from "../../lib/hash.mjs";
import {
  compareStrings,
  lineIdsForNodes,
  requiredString,
  routeGraphNetworkEdges,
} from "./datapack-value-validators.mjs";

export function derivationKind(row, artifactKind) {
  if (["OFFICIAL", "FIELD_VERIFIED", "MANUAL_OVERRIDE", "GENERATED", "FIXTURE"].includes(row.derivationKind)) {
    return row.derivationKind;
  }
  if (artifactKind === "fixture") {
    return "FIXTURE";
  }
  if (row.provenanceKind === "OFFICIAL_SOURCE") {
    return "OFFICIAL";
  }
  if (row.provenanceKind === "OPERATOR_CONFIRMED" || row.provenanceKind === "FIELD_SURVEY") {
    return "FIELD_VERIFIED";
  }
  return "GENERATED";
}

function facilityField(type) {
  return {
    ELEVATOR: "elevator",
    ESCALATOR: "escalator",
    WHEELCHAIR_LIFT: "wheelchair_lift",
  }[type];
}

function buildPackFieldProvenanceContext(pack, artifactKind) {
  const sourceUpdatedAt = new Map((pack.sourceInventory ?? []).map((source) => [source.id, source.updatedAt]));
  const sourceFields = new Map((pack.sourceInventory ?? []).map((source) => [source.id, new Set(source.fields ?? [])]));
  const sourceScopes = sourceCoverageScopeMap(pack.sourceInventory ?? []);
  const defaultSourceId = pack.sourceInventory?.length === 1 ? pack.sourceInventory[0].id : "";
  const lineOperatorIds = new Map((pack.lines ?? []).map((line) => [line.id, line.operatorId]).filter(([, operatorId]) => operatorId));
  const coverageOperatorIdsByLine = coverageOperatorIdsForLines(lineOperatorIds, pack.coverageLineOperatorScopes);
  const stationLineOperatorIds = new Map();
  const stationOperatorIds = new Map();
  const stationLineIds = new Map();
  for (const stationLine of pack.stationLines ?? []) {
    const operatorId = lineOperatorIds.get(stationLine.lineId);
    if (!operatorId) {
      continue;
    }
    stationLineOperatorIds.set(`${stationLine.stationId}:${stationLine.lineId}`, operatorId);
    const operators = stationOperatorIds.get(stationLine.stationId) ?? new Set();
    operators.add(operatorId);
    stationOperatorIds.set(stationLine.stationId, operators);
    const lineIds = stationLineIds.get(stationLine.stationId) ?? new Set();
    lineIds.add(stationLine.lineId);
    stationLineIds.set(stationLine.stationId, lineIds);
  }
  const records = [];
  const addRecord = (row, entityType, entityId, field, operatorIds = [], lineIds = []) => {
    const fieldProvenance = row.fieldProvenance?.[field];
    if (fieldProvenance !== undefined
      && (!fieldProvenance || typeof fieldProvenance !== "object" || Array.isArray(fieldProvenance))) {
      throw new Error(`${entityType}.${field} fieldProvenance must be an object`);
    }
    if (fieldProvenance?.sourceId !== undefined) {
      requiredString(fieldProvenance.sourceId, `${entityType}.${field} fieldProvenance sourceId`);
    }
    const rowSourceId = row.sourceId ?? defaultSourceId;
    if (fieldProvenance?.sourceId !== undefined && fieldProvenance.sourceId !== rowSourceId) {
      for (const linkageField of ["sourceSnapshotId", "providerRecordHash", "evidenceHash", "verifiedAt"]) {
        if (typeof fieldProvenance[linkageField] !== "string" || fieldProvenance[linkageField].trim() === "") {
          throw new Error(`${entityType}.${field} fieldProvenance source change requires explicit ${linkageField}`);
        }
      }
    }
    const provenanceRow = fieldProvenance ? { ...row, ...fieldProvenance } : row;
    const sourceId = provenanceRow.sourceId ?? defaultSourceId;
    if (!sourceId) {
      return;
    }
    if (fieldProvenance && !sourceScopes.has(sourceId)) {
      throw new Error(`${entityType}.${field} fieldProvenance source is missing from sourceInventory: ${sourceId}`);
    }
    const recordDerivationKind =
      entityType === "facility" && field === "status" && !sourceFields.get(sourceId)?.has("status")
        ? "GENERATED"
        : derivationKind(provenanceRow, artifactKind);
    if (fieldProvenance && recordDerivationKind !== "GENERATED" && !sourceFields.get(sourceId)?.has(field)) {
      throw new Error(`${entityType}.${field} fieldProvenance source does not provide ${field}: ${sourceId}`);
    }
    const coverageScopes = recordCoverageScopes(
      sourceScopes.get(sourceId),
      operatorIds,
      lineIds,
      coverageOperatorIdsByLine,
    );
    for (const coverageScope of coverageScopes) {
      records.push({
        entityType,
        entityId,
        field,
        sourceId,
        ...(provenanceRow.sourceSnapshotId ? { sourceSnapshotId: provenanceRow.sourceSnapshotId } : {}),
        ...(provenanceRow.providerRecordHash ? { providerRecordHash: provenanceRow.providerRecordHash } : {}),
        ...(provenanceRow.evidenceHash ? { evidenceHash: provenanceRow.evidenceHash } : {}),
        ...(coverageScope ? { coverageScope } : {}),
        derivationKind: recordDerivationKind,
        verifiedAt: provenanceRow.verifiedAt ?? provenanceRow.lastVerifiedAt ?? provenanceRow.reviewedAt
          ?? provenanceRow.updatedAt ?? sourceUpdatedAt.get(sourceId) ?? "",
      });
    }
  };

  return {
    records,
    addRecord,
    lineOperatorIds,
    stationLineOperatorIds,
    stationOperatorIds,
    stationLineIds,
  };
}

function emitCoreAndTopologyProvenance(
  pack,
  { addRecord, stationOperatorIds, stationLineIds, lineOperatorIds, stationLineOperatorIds },
) {
  for (const station of pack.stations ?? []) {
    addRecord(
      station,
      "station",
      station.id,
      "station_name",
      [...(stationOperatorIds.get(station.id) ?? [])],
      [...(stationLineIds.get(station.id) ?? [])],
    );
  }
  for (const stationLine of pack.stationLines ?? []) {
    const entityId = `${stationLine.stationId}:${stationLine.lineId}`;
    const operatorIds = [lineOperatorIds.get(stationLine.lineId)].filter(Boolean);
    addRecord(stationLine, "station_line", entityId, "line", operatorIds, [stationLine.lineId]);
    addRecord(stationLine, "station_line", entityId, "station_code", operatorIds, [stationLine.lineId]);
  }
  for (const edge of routeGraphNetworkEdges(pack)) {
    const operatorIds = operatorIdsForNodes([edge.fromNodeId, edge.toNodeId], stationLineOperatorIds);
    const lineIds = lineIdsForNodes([edge.fromNodeId, edge.toNodeId]);
    addRecord(edge, "network_edge", edge.id, "network_edges", operatorIds, lineIds);
    addRecord(edge, "network_edge", edge.id, "duration_seconds", operatorIds, lineIds);
    addRecord(edge, "network_edge", edge.id, "distance_meters", operatorIds, lineIds);
  }
  for (const position of pack.routeMapPositions ?? []) {
    const entityId = `${position.stationId}:${position.lineId}:${position.region ?? ""}`;
    const operatorIds = [lineOperatorIds.get(position.lineId)].filter(Boolean);
    addRecord(position, "route_map_position", entityId, "route_map_position", operatorIds, [position.lineId]);
    if (Array.isArray(position.labelPolygon) && position.labelPolygon.length > 0) {
      addRecord(position, "route_map_position", entityId, "route_map_label_polygon", operatorIds, [position.lineId]);
    }
  }
  for (const track of pack.routeMapLineTracks ?? []) {
    const entityId = `${track.lineId}:${track.trackIndex}:${track.region ?? ""}`;
    const operatorIds = [lineOperatorIds.get(track.lineId)].filter(Boolean);
    addRecord(track, "route_map_line_track", entityId, "route_map_line_track", operatorIds, [track.lineId]);
  }
}

function emitTransitScheduleProvenance(pack, { addRecord, lineOperatorIds }) {
  const transitRouteLineIds = new Map((pack.transitRoutes ?? []).map((route) => [route.id, route.lineId]));
  const transitRouteOperatorIds = new Map();
  for (const route of pack.transitRoutes ?? []) {
    const operatorIds = [lineOperatorIds.get(route.lineId)].filter(Boolean);
    transitRouteOperatorIds.set(route.id, operatorIds);
    addRecord(route, "transit_route", route.id, "route", operatorIds, [route.lineId]);
  }
  const serviceOperatorIds = new Map();
  const serviceLineIds = new Map();
  const tripOperatorIds = new Map();
  const tripLineIds = new Map();
  for (const trip of pack.transitTrips ?? []) {
    const lineId = transitRouteLineIds.get(trip.routeId);
    const operatorId = lineOperatorIds.get(lineId);
    if (operatorId) {
      tripOperatorIds.set(trip.id, [operatorId]);
      tripLineIds.set(trip.id, [lineId]);
      const operatorIds = serviceOperatorIds.get(trip.serviceId) ?? new Set();
      operatorIds.add(operatorId);
      serviceOperatorIds.set(trip.serviceId, operatorIds);
      const lineIds = serviceLineIds.get(trip.serviceId) ?? new Set();
      lineIds.add(lineId);
      serviceLineIds.set(trip.serviceId, lineIds);
    }
  }
  for (const calendar of pack.serviceCalendars ?? []) {
    addRecord(
      calendar,
      "service_calendar",
      calendar.serviceId,
      "service_calendar",
      [...(serviceOperatorIds.get(calendar.serviceId) ?? [])],
      [...(serviceLineIds.get(calendar.serviceId) ?? [])],
    );
  }
  for (const calendarDate of pack.serviceCalendarDates ?? []) {
    addRecord(
      calendarDate,
      "service_calendar_date",
      `${calendarDate.serviceId}:${calendarDate.date}`,
      "calendar_date",
      [...(serviceOperatorIds.get(calendarDate.serviceId) ?? [])],
      [...(serviceLineIds.get(calendarDate.serviceId) ?? [])],
    );
  }
  for (const trip of pack.transitTrips ?? []) {
    addRecord(
      trip,
      "transit_trip",
      trip.id,
      "trip",
      tripOperatorIds.get(trip.id) ?? [],
      tripLineIds.get(trip.id) ?? [],
    );
  }
  for (const stopTime of pack.transitStopTimes ?? []) {
    const operatorIds = [lineOperatorIds.get(stopTime.lineId)].filter(Boolean);
    addRecord(
      stopTime,
      "transit_stop_time",
      `${stopTime.tripId}:${stopTime.stopSequence}`,
      "stop_time",
      operatorIds,
      [stopTime.lineId],
    );
  }
  for (const frequency of pack.transitFrequencies ?? []) {
    addRecord(
      frequency,
      "transit_frequency",
      `${frequency.tripId}:${frequency.startTimeSeconds}:${frequency.endTimeSeconds}`,
      "frequency",
      tripOperatorIds.get(frequency.tripId) ?? [],
      tripLineIds.get(frequency.tripId) ?? [],
    );
  }
  const scheduleOperatorIds = [...new Set([...transitRouteOperatorIds.values()].flat())].sort((left, right) =>
    codepointCompare(left, right),
  );
  const scheduleLineIds = [...new Set(transitRouteLineIds.values())].sort((left, right) => codepointCompare(left, right));
  for (const feedInfo of pack.transitFeedInfo ?? []) {
    addRecord(feedInfo, "transit_feed_info", "feed_info", "feed_info", scheduleOperatorIds, scheduleLineIds);
  }
}

function emitAccessibilityAndRealtimeProvenance(
  pack,
  { addRecord, stationOperatorIds, stationLineIds, lineOperatorIds },
) {
  for (const facility of pack.facilities ?? []) {
    const operatorIds = [...(stationOperatorIds.get(facility.stationId) ?? [])];
    const lineIds = facility.lineId ? [facility.lineId] : [...(stationLineIds.get(facility.stationId) ?? [])];
    const field = facilityField(facility.type);
    if (field) {
      addRecord(facility, "facility", facility.id, field, operatorIds, lineIds);
    }
    addRecord(facility, "facility", facility.id, "status", operatorIds, lineIds);
    if (facility.verifiedAt || facility.lastVerifiedAt) {
      addRecord(facility, "facility", facility.id, "verified_at", operatorIds, lineIds);
    }
  }
  for (const evidence of (pack.stationFacilityEvidence ?? [])
    .filter(({ evidenceKind }) => evidenceKind === "NOT_EXISTS")) {
    const operatorIds = [lineOperatorIds.get(evidence.lineId)].filter(Boolean);
    const field = facilityField(evidence.facilityType);
    if (field) {
      const entityId = `${evidence.stationId}:${evidence.lineId}:${evidence.facilityType}`;
      addRecord(evidence, "station_facility_evidence", entityId, field, operatorIds, [evidence.lineId]);
      addRecord(evidence, "station_facility_evidence", entityId, "verified_at", operatorIds, [evidence.lineId]);
    }
  }
  for (const mapping of pack.realtimeProviderStationMappings ?? []) {
    if (mapping.supportsArrivals === true) {
      const operatorIds = [lineOperatorIds.get(mapping.lineId)].filter(Boolean);
      addRecord(
        mapping,
        "realtime_provider_station_mapping",
        `${mapping.providerId}:${mapping.providerStationId}`,
        "realtime_arrival_reference",
        operatorIds,
        [mapping.lineId],
      );
    }
  }
}

export function packFieldProvenance(pack, { artifactKind, sqliteSha256 }) {
  const ctx = buildPackFieldProvenanceContext(pack, artifactKind);
  emitCoreAndTopologyProvenance(pack, ctx);
  emitTransitScheduleProvenance(pack, ctx);
  emitAccessibilityAndRealtimeProvenance(pack, ctx);

  return {
    id: pack.id,
    version: pack.version,
    artifactKind,
    sqliteSha256,
    normalizedSourceInventorySha256: sha256(Buffer.from(JSON.stringify(pack.sourceInventory ?? []))),
    // #957: 원천 문장을 그대로 실은 파생 표의 원천 스냅샷 결속과 매핑 성공·실패 보고(개수와 제외 목록).
    ...(pack.transferGuideReport ? { derivedTables: { transfer_guide_steps: pack.transferGuideReport } } : {}),
    records: ctx.records.sort((left, right) =>
      codepointCompare(`${left.entityType}:${left.entityId}:${left.field}:${left.sourceId}`, `${right.entityType}:${right.entityId}:${right.field}:${right.sourceId}`),
    ),
  };
}

function sourceCoverageScopeMap(sourceInventory) {
  const scopes = new Map();
  for (const source of sourceInventory) {
    if (!source.coverageScope || typeof source.coverageScope !== "object" || Array.isArray(source.coverageScope)) {
      continue;
    }
    scopes.set(source.id, {
      regionIds: Array.isArray(source.coverageScope.regionIds) ? [...source.coverageScope.regionIds] : [],
      operatorIds: Array.isArray(source.coverageScope.operatorIds) ? [...source.coverageScope.operatorIds] : [],
      lineIds: Array.isArray(source.coverageScope.lineIds) ? [...source.coverageScope.lineIds] : [],
      sourceDomains: Array.isArray(source.coverageScope.sourceDomains) ? [...source.coverageScope.sourceDomains] : [],
    });
  }
  return scopes;
}

function coverageOperatorIdsForLines(lineOperatorIds, coverageLineOperatorScopes) {
  const result = new Map();
  for (const scope of coverageLineOperatorScopes ?? []) {
    if (!lineOperatorIds.has(scope.lineId)) {
      continue;
    }
    const operatorIds = result.get(scope.lineId) ?? new Set();
    operatorIds.add(scope.operatorId);
    result.set(scope.lineId, operatorIds);
  }
  for (const [lineId, operatorId] of lineOperatorIds.entries()) {
    if (!result.has(lineId)) {
      result.set(lineId, new Set([operatorId]));
    }
  }
  return result;
}

function recordCoverageScopes(sourceScope, operatorIds, lineIds, coverageOperatorIdsByLine) {
  if (!sourceScope) {
    return [null];
  }
  const opIdSet = new Set(operatorIds);
  const lineIdSet = new Set(lineIds);
  const sourceScopeOpIdSet = new Set(sourceScope.operatorIds);
  const scopedOperatorIds = sourceScope.operatorIds.filter((operatorId) => opIdSet.has(operatorId));
  const scopedLineIds = (sourceScope.lineIds.length > 0
    ? sourceScope.lineIds.filter((lineId) => lineIdSet.has(lineId))
    : sourceScope.sourceDomains.includes("accessibility_facilities")
      ? lineIds.filter((lineId) =>
          [...(coverageOperatorIdsByLine.get(lineId) ?? [])].some((operatorId) =>
            sourceScopeOpIdSet.has(operatorId),
          ))
      : []).sort();
  if (sourceScope.lineIds.length > 0 && lineIds.length > 0 && scopedLineIds.length === 0) {
    throw new Error("source coverageScope lineIds do not include record lineIds");
  }
  if (scopedLineIds.length === 0) {
    return [{
      regionIds: sourceScope.regionIds,
      operatorIds: scopedOperatorIds.length > 0 ? scopedOperatorIds : sourceScope.operatorIds,
      sourceDomains: sourceScope.sourceDomains,
    }];
  }
  return scopedLineIds.flatMap((lineId) => {
    const scopedLineOperatorIds = [...(coverageOperatorIdsByLine.get(lineId) ?? [])]
      .filter((operatorId) => sourceScopeOpIdSet.has(operatorId))
      .sort(compareStrings);
    if (scopedLineOperatorIds.length === 0) {
      throw new Error(`source coverageScope does not include operator for record line: ${lineId}`);
    }
    return scopedLineOperatorIds.map((operatorId) => ({
      regionIds: sourceScope.regionIds,
      operatorIds: [operatorId],
      lineIds: [lineId],
      sourceDomains: sourceScope.sourceDomains,
    }));
  });
}

function operatorIdsForNodes(nodeIds, stationLineOperatorIds) {
  return [
    ...new Set(
      nodeIds.map((nodeId) => stationLineOperatorIds.get(canonicalStationLineNodeId(nodeId))).filter(Boolean),
    ),
  ].sort((left, right) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
}

function canonicalStationLineNodeId(nodeId) {
  const parts = String(nodeId).split(":");
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : nodeId;
}
