import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codepointCompare } from "../../lib/codepoint-compare.mjs";
import { sha256 } from "../../lib/hash.mjs";
import { buildStationBindings, normalizeSeoulMetroCongestion } from "../normalize-seoul-metro-congestion.mjs";
import { canonicalJson } from "./manifest-validation.mjs";
import { networkEdgeStairColumns } from "./network-edge-stair-columns.mjs";
import { officialOdFareQuoteSetHash } from "./official-od-fare-evidence.mjs";
import { serviceDayStopTimes } from "./service-day-seconds.mjs";
import {
  boolFlag,
  canonicalFareAdditionalSteps,
  canonicalLabelPolygon,
  isAsymmetricTransferLink,
  normalizedAccessibilityStatus,
  officialOdFareQuoteValues,
  optionalLatitude,
  optionalLongitude,
  optionalNonNegativeInteger,
  requiredInteger,
  requiredNonNegativeFiniteNumber,
  requiredNonNegativeInteger,
  requiredPositiveInteger,
  requiredString,
  routeGraphNetworkEdges,
  serviceDate,
  timestamp,
  validatedItxStationCatalogEvidence,
} from "./datapack-value-validators.mjs";

const root = path.resolve(import.meta.dirname, "../../..");

const CONGESTION_CANDIDATE_ID = "seoul-metro-congestion-statistics";
const CONGESTION_PRODUCTION_USE_SCOPE = "SERVER_ROUTE_BUNDLE_STATION_CONGESTION";

function assertCongestionProductionUseAdmission(repositoryRoot, snapshot, snapshotFile) {
  const candidatesPath = path.join(repositoryRoot, "tools/datapack/source-candidates.json");
  const notAdmitted = (reason) =>
    new Error(`source is not admitted for station congestion: ${CONGESTION_CANDIDATE_ID} (${reason})`);
  if (!existsSync(candidatesPath)) throw notAdmitted("source-candidates.json is missing");
  const matches = (JSON.parse(readFileSync(candidatesPath, "utf8")).candidates ?? [])
    .filter(({ id }) => id === CONGESTION_CANDIDATE_ID);
  const admission = matches[0]?.evidence?.productionUseAdmission;
  if (matches.length !== 1
    || matches[0].capabilities?.congestion?.productionUseAllowed !== true
    || admission?.decision !== "APPROVED"
    || admission.productionUseAllowed !== true
    || admission.scope !== CONGESTION_PRODUCTION_USE_SCOPE) {
    throw notAdmitted("production use is not approved");
  }
  if (admission.rawSha256 !== snapshot.rawSha256 || admission.contentSha256 !== snapshot.contentSha256) {
    throw notAdmitted(`approval does not cover snapshot ${snapshotFile}`);
  }
}

function loadSeoulMetroCongestionForBuild(repositoryRoot, pack) {
  const sourcesDir = path.join(repositoryRoot, "tools/datapack/sources");
  if (!existsSync(sourcesDir)) {
    throw new Error("missing Seoul Metro congestion snapshot in production build: sources directory does not exist");
  }
  const files = readdirSync(sourcesDir)
    .filter((f) => /^seoul-metro-congestion-\d{8}T\d{6}Z\.json$/u.test(f))
    .sort();
  if (files.length === 0) {
    throw new Error("missing Seoul Metro congestion snapshot in production build");
  }
  const latestFile = files[files.length - 1];
  const snapshot = JSON.parse(readFileSync(path.join(sourcesDir, latestFile), "utf8"));
  assertCongestionProductionUseAdmission(repositoryRoot, snapshot, latestFile);
  if (!Array.isArray(snapshot.rows)) {
    throw new Error(`${latestFile}: rows must be an array`);
  }
  const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
  if (snapshot.rowCount !== snapshot.rows.length) {
    throw new Error(`${latestFile}: rowCount ${snapshot.rowCount} does not match rows.length ${snapshot.rows.length}`);
  }
  if (sha256Hex(JSON.stringify(snapshot.rows)) !== snapshot.contentSha256) {
    throw new Error(`${latestFile}: contentSha256 does not match the stored rows`);
  }
  const rawFile = latestFile.replace(/\.json$/u, ".raw.json");
  const rawPath = path.join(sourcesDir, rawFile);
  if (!existsSync(rawPath)) {
    throw new Error(`${latestFile}: raw response archive ${rawFile} is missing`);
  }
  const rawBytes = readFileSync(rawPath);
  if (sha256Hex(rawBytes) !== snapshot.rawSha256) {
    throw new Error(`${latestFile}: rawSha256 does not match raw response archive ${rawFile}`);
  }
  if (sha256Hex(JSON.stringify(JSON.parse(rawBytes.toString("utf8")).data)) !== snapshot.contentSha256) {
    throw new Error(`${latestFile}: raw response archive data does not match contentSha256`);
  }

  const membershipFiles = readdirSync(sourcesDir)
    .filter((f) => /^seoul-station-code-membership-\d{8}T\d{6}Z\.json$/u.test(f))
    .sort();
  if (membershipFiles.length === 0) {
    throw new Error("missing Seoul station code membership artifact for congestion normalization");
  }
  const membership = JSON.parse(readFileSync(path.join(sourcesDir, membershipFiles[membershipFiles.length - 1]), "utf8"));

  return normalizeSeoulMetroCongestion({
    snapshot,
    stationBindings: buildStationBindings({ membership, pack }),
  });
}

function assertCongestionRowsExistInPack(pack, stats) {
  const stationIds = new Set((pack.stations ?? []).map(({ id }) => id));
  const lineIds = new Set((pack.lines ?? []).map(({ id }) => id));
  const memberships = new Set((pack.stationLines ?? []).map(({ stationId, lineId }) => `${stationId}|${lineId}`));
  const missing = new Set();
  for (const row of stats) {
    const stationId = row.station_id ?? row.stationId;
    const lineId = row.line_id ?? row.lineId;
    if (!stationIds.has(stationId)) missing.add(`station ${stationId}`);
    else if (!lineIds.has(lineId)) missing.add(`line ${lineId}`);
    else if (!memberships.has(`${stationId}|${lineId}`)) missing.add(`station_lines ${stationId}|${lineId}`);
  }
  if (missing.size > 0) {
    throw new Error(`station_congestion_stats references ids missing from the pack: ${[...missing].sort(codepointCompare).join(", ")}`);
  }
}

function insertCoreCatalogAndGuideTables(database, pack) {
  insertCatalogMetadata(database, pack);
  insertRows(database, "operators", ["id", "name_ko", "name_en"], pack.operators, (row) => [
    requiredString(row.id, "operators.id"),
    requiredString(row.nameKo, "operators.nameKo"),
    row.nameEn ?? "",
  ]);
  insertRows(database, "lines", ["id", "operator_id", "name_ko", "name_en", "color"], pack.lines, (row) => [
    requiredString(row.id, "lines.id"),
    requiredString(row.operatorId, "lines.operatorId"),
    requiredString(row.nameKo, "lines.nameKo"),
    row.nameEn ?? "",
    row.color ?? "",
  ]);
  insertRows(
    database,
    "stations",
    [
      "id",
      "name_ko",
      "name_en",
      "name_sub",
      "normalized_name",
      "region",
      "latitude",
      "longitude",
      "data_quality_level",
      "data_source_type",
      "last_verified_at",
    ],
    pack.stations,
    (row) => [
      requiredString(row.id, "stations.id"),
      requiredString(row.nameKo, "stations.nameKo"),
      row.nameEn ?? "",
      row.nameSub ?? "",
      requiredString(row.normalizedName, "stations.normalizedName"),
      row.region ?? "",
      row.latitude ?? null,
      row.longitude ?? null,
      row.dataQualityLevel ?? "LEVEL_1",
      row.dataSourceType ?? "OFFICIAL_FILE",
      timestamp(row.lastVerifiedAt),
    ],
  );
  insertRows(database, "station_aliases", ["station_id", "alias", "normalized_alias"], pack.stationAliases ?? [], (row) => [
    requiredString(row.stationId, "stationAliases.stationId"),
    requiredString(row.alias, "stationAliases.alias"),
    requiredString(row.normalizedAlias, "stationAliases.normalizedAlias"),
  ]);
  insertRows(
    database,
    "station_lines",
    ["station_id", "line_id", "station_code", "line_sequence", "platform_info"],
    pack.stationLines,
    (row) => [
      requiredString(row.stationId, "stationLines.stationId"),
      requiredString(row.lineId, "stationLines.lineId"),
      row.stationCode ?? "",
      requiredInteger(row.lineSequence, "stationLines.lineSequence"),
      row.platformInfo ?? "",
    ],
  );
  insertRows(
    database,
    "station_contacts",
    ["station_id", "line_id", "phone", "phone_raw", "source_snapshot_id"],
    pack.stationContacts ?? [],
    (row) => [
      requiredString(row.stationId ?? row.station_id, "stationContacts.stationId"),
      requiredString(row.lineId ?? row.line_id, "stationContacts.lineId"),
      requiredString(row.phone, "stationContacts.phone"),
      requiredString(row.phoneRaw ?? row.phone_raw, "stationContacts.phoneRaw"),
      requiredString(row.sourceSnapshotId ?? row.source_snapshot_id, "stationContacts.sourceSnapshotId"),
    ],
  );
  insertRows(
    database,
    "transfer_guide_sources",
    ["source_snapshot_id", "dataset_label", "attribution", "raw_sha256"],
    pack.transferGuideSources ?? [],
    (row) => [
      requiredString(row.sourceSnapshotId ?? row.source_snapshot_id, "transferGuideSources.sourceSnapshotId"),
      requiredString(row.datasetLabel ?? row.dataset_label, "transferGuideSources.datasetLabel"),
      requiredString(row.attribution, "transferGuideSources.attribution"),
      requiredString(row.rawSha256 ?? row.raw_sha256, "transferGuideSources.rawSha256"),
    ],
  );
  insertRows(
    database,
    "transfer_guide_steps",
    ["station_id", "from_line_id", "from_prev_station_id", "to_line_id", "to_next_station_id", "step_order", "detail", "source_snapshot_id"],
    pack.transferGuideSteps ?? [],
    (row) => [
      requiredString(row.stationId ?? row.station_id, "transferGuideSteps.stationId"),
      requiredString(row.fromLineId ?? row.from_line_id, "transferGuideSteps.fromLineId"),
      requiredString(row.fromPrevStationId ?? row.from_prev_station_id, "transferGuideSteps.fromPrevStationId"),
      requiredString(row.toLineId ?? row.to_line_id, "transferGuideSteps.toLineId"),
      requiredString(row.toNextStationId ?? row.to_next_station_id, "transferGuideSteps.toNextStationId"),
      requiredInteger(row.stepOrder ?? row.step_order, "transferGuideSteps.stepOrder"),
      requiredString(row.detail, "transferGuideSteps.detail"),
      requiredString(row.sourceSnapshotId ?? row.source_snapshot_id, "transferGuideSteps.sourceSnapshotId"),
    ],
  );
}

function insertFareTables(database, pack, officialOdFareAdmissions) {
  insertRows(
    database,
    "fare_zones",
    ["id", "name_ko", "region", "currency_code", "source_id"],
    pack.fareZones ?? [],
    (row) => [
      requiredString(row.id, "fareZones.id"),
      requiredString(row.nameKo, "fareZones.nameKo"),
      requiredString(row.region, "fareZones.region"),
      row.currencyCode ?? "KRW",
      row.sourceId ?? "",
    ],
  );
  insertRows(
    database,
    "fare_rules",
    ["id", "zone_id", "base_card_fare", "base_cash_fare", "base_distance_meters", "additional_steps_json"],
    pack.fareRules ?? [],
    (row) => [
      requiredString(row.id, "fareRules.id"),
      requiredString(row.zoneId, "fareRules.zoneId"),
      requiredNonNegativeInteger(row.baseCardFare, "fareRules.baseCardFare"),
      requiredNonNegativeInteger(row.baseCashFare, "fareRules.baseCashFare"),
      requiredNonNegativeInteger(row.baseDistanceMeters, "fareRules.baseDistanceMeters"),
      canonicalFareAdditionalSteps(row.additionalSteps ?? [], "fareRules.additionalSteps"),
    ],
  );
  insertRows(
    database,
    "fare_discounts",
    ["id", "zone_id", "rider_type", "card_fare", "cash_fare", "free_ride", "description_ko"],
    pack.fareDiscounts ?? [],
    (row) => [
      requiredString(row.id, "fareDiscounts.id"),
      requiredString(row.zoneId, "fareDiscounts.zoneId"),
      requiredString(row.riderType, "fareDiscounts.riderType"),
      optionalNonNegativeInteger(row.cardFare, "fareDiscounts.cardFare"),
      optionalNonNegativeInteger(row.cashFare, "fareDiscounts.cashFare"),
      boolFlag(row.freeRide ?? false, "fareDiscounts.freeRide"),
      row.descriptionKo ?? "",
    ],
  );
  insertRows(
    database,
    "station_fare_zones",
    ["station_id", "line_id", "zone_id"],
    pack.stationFareZones ?? [],
    (row) => [
      requiredString(row.stationId, "stationFareZones.stationId"),
      requiredString(row.lineId, "stationFareZones.lineId"),
      requiredString(row.zoneId, "stationFareZones.zoneId"),
    ],
  );
  const officialOdFareQuotes = (pack.officialOdFareQuotes ?? [])
    .map((row) => {
      const admission = officialOdFareAdmissions.get(row.sourceId);
      return { admission, row, values: officialOdFareQuoteValues(row, admission) };
    })
    .sort((left, right) => codepointCompare(left.values[0], right.values[0])
      || codepointCompare(left.values[1], right.values[1]));
  for (const admission of new Set(officialOdFareQuotes.map(({ admission }) => admission))) {
    const sourceQuotes = officialOdFareQuotes.filter(({ admission: rowAdmission }) => rowAdmission === admission);
    if (sourceQuotes.length !== admission.quoteCount) {
      throw new Error("officialOdFareQuotes count must match admission");
    }
    if (officialOdFareQuoteSetHash(sourceQuotes.map(({ row }) => row)) !== admission.quoteSetHash) {
      throw new Error("officialOdFareQuotes quote set hash must match admission");
    }
  }
  insertRows(
    database,
    "official_od_fare_quotes",
    [
      "origin_station_id",
      "destination_station_id",
      "source_id",
      "snapshot_id",
      "mapping_ledger_hash",
      "gnrl_card_fare",
      "gnrl_cash_fare",
      "yung_card_fare",
      "yung_cash_fare",
      "child_card_fare",
      "child_cash_fare",
    ],
    officialOdFareQuotes,
    ({ values }) => values,
  );
}

function insertTransitScheduleTables(database, pack) {
  insertRows(
    database,
    "service_calendars",
    [
      "service_id",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
      "start_date",
      "end_date",
      "timezone",
    ],
    pack.serviceCalendars ?? [],
    (row) => [
      requiredString(row.serviceId, "serviceCalendars.serviceId"),
      boolFlag(row.monday, "serviceCalendars.monday"),
      boolFlag(row.tuesday, "serviceCalendars.tuesday"),
      boolFlag(row.wednesday, "serviceCalendars.wednesday"),
      boolFlag(row.thursday, "serviceCalendars.thursday"),
      boolFlag(row.friday, "serviceCalendars.friday"),
      boolFlag(row.saturday, "serviceCalendars.saturday"),
      boolFlag(row.sunday, "serviceCalendars.sunday"),
      serviceDate(row.startDate, "serviceCalendars.startDate"),
      serviceDate(row.endDate, "serviceCalendars.endDate"),
      row.timezone ?? "Asia/Seoul",
    ],
  );
  insertRows(
    database,
    "service_calendar_dates",
    ["service_id", "date", "exception_type"],
    pack.serviceCalendarDates ?? [],
    (row) => [
      requiredString(row.serviceId, "serviceCalendarDates.serviceId"),
      serviceDate(row.date, "serviceCalendarDates.date"),
      requiredInteger(row.exceptionType, "serviceCalendarDates.exceptionType"),
    ],
  );
  insertRows(
    database,
    "transit_routes",
    ["id", "line_id", "route_short_name", "route_long_name", "direction_name", "timezone"],
    pack.transitRoutes ?? [],
    (row) => [
      requiredString(row.id, "transitRoutes.id"),
      requiredString(row.lineId, "transitRoutes.lineId"),
      row.routeShortName ?? "",
      row.routeLongName ?? "",
      row.directionName ?? "",
      row.timezone ?? "Asia/Seoul",
    ],
  );
  insertRows(
    database,
    "transit_trips",
    [
      "id",
      "route_id",
      "service_id",
      "trip_headsign",
      "direction_id",
      "service_pattern",
      "service_class",
      "train_no",
      "service_day_start_seconds",
    ],
    pack.transitTrips ?? [],
    (row) => {
      if (row.trainNo != null && typeof row.trainNo !== "string") {
        throw new TypeError("transitTrips.trainNo must be a string when present");
      }
      const trainNo = typeof row.trainNo === "string" && row.trainNo.trim() !== ""
        ? row.trainNo.trim()
        : null;
      return [
        requiredString(row.id, "transitTrips.id"),
        requiredString(row.routeId, "transitTrips.routeId"),
        requiredString(row.serviceId, "transitTrips.serviceId"),
        row.tripHeadsign ?? "",
        row.directionId ?? "",
        row.servicePattern ?? "LOCAL",
        row.serviceClass ?? "SUBWAY",
        trainNo,
        row.serviceDayStartSeconds ?? 0,
      ];
    },
  );
  insertRows(
    database,
    "transit_stop_times",
    [
      "trip_id",
      "stop_sequence",
      "station_id",
      "line_id",
      "arrival_seconds",
      "departure_seconds",
      "pickup_type",
      "drop_off_type",
    ],
    // #918: 원천이 00:00~02:59로 적은 자정 이후 시각은 전날 운행일의 24시 이후 초로 싣는다(운행일 경계 03:00).
    // 바꾼 뒤 trip 안 시각이 줄어들면(경계를 가로지르는 열차) validate-datapack의 순서 검사가 팩을 거부한다.
    serviceDayStopTimes(pack.transitStopTimes ?? []),
    (row) => [
      requiredString(row.tripId, "transitStopTimes.tripId"),
      requiredPositiveInteger(row.stopSequence, "transitStopTimes.stopSequence"),
      requiredString(row.stationId, "transitStopTimes.stationId"),
      requiredString(row.lineId, "transitStopTimes.lineId"),
      requiredNonNegativeInteger(row.arrivalSeconds, "transitStopTimes.arrivalSeconds"),
      requiredNonNegativeInteger(row.departureSeconds, "transitStopTimes.departureSeconds"),
      row.pickupType ?? 0,
      row.dropOffType ?? 0,
    ],
  );
  insertRows(
    database,
    "transit_frequencies",
    ["trip_id", "start_time_seconds", "end_time_seconds", "headway_seconds", "exact_times"],
    pack.transitFrequencies ?? [],
    (row) => [
      requiredString(row.tripId, "transitFrequencies.tripId"),
      requiredNonNegativeInteger(row.startTimeSeconds, "transitFrequencies.startTimeSeconds"),
      requiredPositiveInteger(row.endTimeSeconds, "transitFrequencies.endTimeSeconds"),
      requiredPositiveInteger(row.headwaySeconds, "transitFrequencies.headwaySeconds"),
      boolFlag(row.exactTimes ?? false, "transitFrequencies.exactTimes"),
    ],
  );
  insertRows(
    database,
    "transit_feed_info",
    ["id", "feed_end_date"],
    pack.transitFeedInfo ?? [],
    (row) => [1, serviceDate(row.feedEndDate, "transitFeedInfo.feedEndDate")],
  );
  const routeServiceEvidence = validatedItxStationCatalogEvidence.get(pack);
  if (routeServiceEvidence != null) {
    const { artifactEvidence, stationCatalogEvidence } = routeServiceEvidence;
    database.prepare("DELETE FROM route_service_artifact_evidence WHERE service_class = 'ITX_CHEONGCHUN'").run();
    database.prepare("DELETE FROM route_service_station_catalog_evidence WHERE service_class = 'ITX_CHEONGCHUN'").run();
    insertRows(
      database,
      "route_service_artifact_evidence",
      [
        "service_class",
        "timetable_artifact_id",
        "timetable_artifact_sha256",
        "canonical_pack_id",
        "canonical_pack_sha256",
        "canonical_pack_sqlite_sha256",
        "admission_status",
        "admission_eligible",
        "fresh_until",
        "source_issue",
      ],
      [artifactEvidence],
      (row) => [
        requiredString(row.serviceClass, "routeServiceArtifactEvidence.artifactEvidence.serviceClass"),
        requiredString(row.timetableArtifactId, "routeServiceArtifactEvidence.artifactEvidence.timetableArtifactId"),
        requiredString(row.timetableArtifactSha256, "routeServiceArtifactEvidence.artifactEvidence.timetableArtifactSha256"),
        requiredString(row.canonicalPackId, "routeServiceArtifactEvidence.artifactEvidence.canonicalPackId"),
        requiredString(row.canonicalPackSha256, "routeServiceArtifactEvidence.artifactEvidence.canonicalPackSha256"),
        requiredString(row.canonicalPackSqliteSha256, "routeServiceArtifactEvidence.artifactEvidence.canonicalPackSqliteSha256"),
        requiredString(row.admissionStatus, "routeServiceArtifactEvidence.artifactEvidence.admissionStatus"),
        boolFlag(row.admissionEligible, "routeServiceArtifactEvidence.artifactEvidence.admissionEligible"),
        row.freshUntil ?? null,
        requiredInteger(row.sourceIssue, "routeServiceArtifactEvidence.artifactEvidence.sourceIssue"),
      ],
    );
    insertRows(
      database,
      "route_service_station_catalog_evidence",
      [
        "service_class",
        "station_catalog_artifact_kind",
        "station_catalog_manifest_version",
        "station_catalog_pack_id",
        "station_catalog_station_set_sha256",
        "station_catalog_payload_sha256",
        "station_catalog_manifest_sha256",
        "admission_status",
        "admission_eligible",
        "fresh_until",
        "source_issue",
      ],
      [stationCatalogEvidence],
      (row) => [
        requiredString(row.serviceClass, "routeServiceArtifactEvidence.stationCatalogEvidence.serviceClass"),
        requiredString(row.stationCatalogArtifactKind, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogArtifactKind"),
        requiredInteger(row.stationCatalogManifestVersion, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogManifestVersion"),
        requiredString(row.stationCatalogPackId, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogPackId"),
        requiredString(row.stationCatalogStationSetSha256, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogStationSetSha256"),
        requiredString(row.stationCatalogPayloadSha256, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogPayloadSha256"),
        requiredString(row.stationCatalogManifestSha256, "routeServiceArtifactEvidence.stationCatalogEvidence.stationCatalogManifestSha256"),
        requiredString(row.admissionStatus, "routeServiceArtifactEvidence.stationCatalogEvidence.admissionStatus"),
        boolFlag(row.admissionEligible, "routeServiceArtifactEvidence.stationCatalogEvidence.admissionEligible"),
        row.freshUntil ?? null,
        requiredInteger(row.sourceIssue, "routeServiceArtifactEvidence.stationCatalogEvidence.sourceIssue"),
      ],
    );
  }
}

function insertRealtimeAndNetworkTables(database, pack, networkEdges) {
  insertRows(
    database,
    "realtime_provider_line_mappings",
    [
      "provider_id",
      "provider_line_id",
      "line_id",
      "source_id",
      "supports_arrivals",
      "supports_train_positions",
      "mapping_confidence",
      "updated_at",
    ],
    pack.realtimeProviderLineMappings ?? [],
    (row) => [
      requiredString(row.providerId, "realtimeProviderLineMappings.providerId"),
      requiredString(row.providerLineId, "realtimeProviderLineMappings.providerLineId"),
      requiredString(row.lineId, "realtimeProviderLineMappings.lineId"),
      requiredString(row.sourceId, "realtimeProviderLineMappings.sourceId"),
      boolFlag(row.supportsArrivals, "realtimeProviderLineMappings.supportsArrivals"),
      boolFlag(row.supportsTrainPositions, "realtimeProviderLineMappings.supportsTrainPositions"),
      row.mappingConfidence ?? "UNKNOWN",
      timestamp(row.updatedAt),
    ],
  );
  insertRows(
    database,
    "realtime_provider_station_mappings",
    [
      "provider_id",
      "provider_line_id",
      "provider_station_id",
      "station_id",
      "line_id",
      "source_id",
      "query_name",
      "supports_arrivals",
      "supports_train_positions",
      "mapping_confidence",
      "updated_at",
    ],
    pack.realtimeProviderStationMappings ?? [],
    (row) => [
      requiredString(row.providerId, "realtimeProviderStationMappings.providerId"),
      requiredString(row.providerLineId, "realtimeProviderStationMappings.providerLineId"),
      requiredString(row.providerStationId, "realtimeProviderStationMappings.providerStationId"),
      requiredString(row.stationId, "realtimeProviderStationMappings.stationId"),
      requiredString(row.lineId, "realtimeProviderStationMappings.lineId"),
      requiredString(row.sourceId, "realtimeProviderStationMappings.sourceId"),
      row.queryName ?? "",
      boolFlag(row.supportsArrivals, "realtimeProviderStationMappings.supportsArrivals"),
      boolFlag(row.supportsTrainPositions, "realtimeProviderStationMappings.supportsTrainPositions"),
      row.mappingConfidence ?? "UNKNOWN",
      timestamp(row.updatedAt),
    ],
  );
  insertRows(
    database,
    "out_of_station_transfer_links",
    [
      "id",
      "from_station_id",
      "from_line_id",
      "to_station_id",
      "to_line_id",
      "from_exit_id",
      "to_exit_id",
      "duration_seconds",
      "distance_meters",
      "bidirectional",
      "requires_fare_exit",
      "requires_reentry",
      "covered_route",
      "crossing_risk",
      "slope_level",
      "curb_cut_status",
      "sidewalk_status",
      "accessibility_status",
      "stair_access_state",
      "reliability_score",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "provenance_kind",
      "verification_status",
      "last_field_verified_at",
      "evidence_hash",
    ],
    [...(pack.outOfStationTransferLinks ?? [])].sort(
      (a, b) =>
        (a.durationSeconds ?? 0) - (b.durationSeconds ?? 0) ||
        codepointCompare(String(a.id), String(b.id)),
    ),
    (row) => [
      requiredString(row.id, "outOfStationTransferLinks.id"),
      requiredString(row.fromStationId, "outOfStationTransferLinks.fromStationId"),
      requiredString(row.fromLineId, "outOfStationTransferLinks.fromLineId"),
      requiredString(row.toStationId, "outOfStationTransferLinks.toStationId"),
      requiredString(row.toLineId, "outOfStationTransferLinks.toLineId"),
      row.fromExitId ?? null,
      row.toExitId ?? null,
      row.durationSeconds ?? 0,
      row.distanceMeters ?? 0,
      boolFlag(
        isAsymmetricTransferLink(row) ? false : row.bidirectional,
        "outOfStationTransferLinks.bidirectional",
      ),
      boolFlag(row.requiresFareExit ?? true, "outOfStationTransferLinks.requiresFareExit"),
      boolFlag(row.requiresReentry ?? true, "outOfStationTransferLinks.requiresReentry"),
      row.coveredRoute ?? "UNKNOWN",
      row.crossingRisk ?? "UNKNOWN",
      row.slopeLevel ?? 1,
      row.curbCutStatus ?? "UNKNOWN",
      row.sidewalkStatus ?? "UNKNOWN",
      normalizedAccessibilityStatus(row.accessibilityStatus, "outOfStationTransferLinks.accessibilityStatus"),
      row.stairAccessState ?? "UNKNOWN",
      row.reliabilityScore ?? 100,
      row.sourceId ?? "",
      row.sourceSnapshotId ?? "",
      row.providerRecordHash ?? "",
      row.provenanceKind ?? "UNKNOWN",
      row.verificationStatus ?? "UNKNOWN",
      timestamp(row.lastFieldVerifiedAt ?? row.lastVerifiedAt),
      row.evidenceHash ?? "",
    ],
  );
  insertRows(
    database,
    "network_edges",
    [
      "id",
      "from_node_id",
      "to_node_id",
      "duration_seconds",
      "distance_meters",
      "edge_type",
      "service_pattern",
      "service_class",
      "includes_stairs",
      "stair_access_state",
      "accessibility_status",
      "reliability_score",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "provenance_kind",
      "verification_status",
      "facility_id",
      "last_verified_at",
      "evidence_hash",
    ],
    networkEdges,
    (row) => {
      // AquilaXk/easysubway-backend#480: 서버 번들과 같은 계단 칸 규칙(상태 기준, 어긋나면 거부).
      const { includesStairs, stairAccessState } = networkEdgeStairColumns(row, row.id);
      const accessibilityStatus = normalizedAccessibilityStatus(
        row.accessibilityStatus,
        "networkEdges.accessibilityStatus",
      );

      return [
        requiredString(row.id, "networkEdges.id"),
        requiredString(row.fromNodeId, "networkEdges.fromNodeId"),
        requiredString(row.toNodeId, "networkEdges.toNodeId"),
        row.durationSeconds ?? 0,
        row.distanceMeters ?? 0,
        row.edgeType ?? "WALKWAY",
        row.servicePattern ?? "",
        row.serviceClass ?? "SUBWAY",
        includesStairs,
        stairAccessState,
        accessibilityStatus,
        row.reliabilityScore ?? 100,
        row.sourceId ?? "",
        row.sourceSnapshotId ?? "",
        row.providerRecordHash ?? "",
        row.provenanceKind ?? "UNKNOWN",
        row.verificationStatus ?? "UNKNOWN",
        row.facilityId ?? null,
        timestamp(row.verifiedAt ?? row.lastVerifiedAt),
        row.evidenceHash ?? "",
      ];
    },
  );
  insertRows(
    database,
    "route_map_positions",
    [
      "station_id",
      "line_id",
      "region",
      "x",
      "y",
      "label_dx",
      "label_dy",
      "label_polygon",
      "up_path",
      "down_path",
      "source_id",
      "source_name",
      "source_url",
      "license",
      "license_status",
      "commercial_use_allowed",
      "attribution_required",
      "reviewed_at",
      "updated_at",
    ],
    pack.routeMapPositions ?? [],
    (row) => [
      requiredString(row.stationId, "routeMapPositions.stationId"),
      requiredString(row.lineId, "routeMapPositions.lineId"),
      requiredString(row.region, "routeMapPositions.region"),
      requiredNonNegativeFiniteNumber(row.x, "routeMapPositions.x"),
      requiredNonNegativeFiniteNumber(row.y, "routeMapPositions.y"),
      row.labelDx ?? 0,
      row.labelDy ?? 0,
      canonicalLabelPolygon(row.labelPolygon, "routeMapPositions.labelPolygon"),
      row.upPath ?? "",
      row.downPath ?? "",
      requiredString(row.sourceId, "routeMapPositions.sourceId"),
      requiredString(row.sourceName, "routeMapPositions.sourceName"),
      requiredString(row.sourceUrl, "routeMapPositions.sourceUrl"),
      requiredString(row.license, "routeMapPositions.license"),
      requiredString(row.licenseStatus, "routeMapPositions.licenseStatus"),
      boolFlag(row.commercialUseAllowed, "routeMapPositions.commercialUseAllowed"),
      boolFlag(row.attributionRequired, "routeMapPositions.attributionRequired"),
      timestamp(row.reviewedAt),
      timestamp(row.updatedAt),
    ],
  );
  insertRows(
    database,
    "route_map_line_tracks",
    [
      "region",
      "line_id",
      "track_index",
      "path",
      "svg_color",
      "source_id",
      "source_name",
      "source_url",
      "license",
      "license_status",
      "commercial_use_allowed",
      "attribution_required",
      "updated_at",
    ],
    pack.routeMapLineTracks ?? [],
    (row) => [
      requiredString(row.region, "routeMapLineTracks.region"),
      requiredString(row.lineId, "routeMapLineTracks.lineId"),
      requiredNonNegativeInteger(row.trackIndex, "routeMapLineTracks.trackIndex"),
      requiredString(row.path, "routeMapLineTracks.path"),
      row.svgColor ?? "",
      requiredString(row.sourceId, "routeMapLineTracks.sourceId"),
      requiredString(row.sourceName, "routeMapLineTracks.sourceName"),
      requiredString(row.sourceUrl, "routeMapLineTracks.sourceUrl"),
      requiredString(row.license, "routeMapLineTracks.license"),
      requiredString(row.licenseStatus, "routeMapLineTracks.licenseStatus"),
      boolFlag(row.commercialUseAllowed, "routeMapLineTracks.commercialUseAllowed"),
      boolFlag(row.attributionRequired, "routeMapLineTracks.attributionRequired"),
      timestamp(row.updatedAt),
    ],
  );
}

function insertAccessibilityAndPathwayTables(database, pack, isProductionPack) {
  insertRows(
    database,
    "station_exits",
    [
      "id",
      "station_id",
      "exit_number",
      "description",
      "latitude",
      "longitude",
      "has_elevator_connection",
      "source_id",
      "source_snapshot_id",
      "data_source_type",
      "last_verified_at",
    ],
    pack.stationExits ?? [],
    (row) => [
      requiredString(row.id, "stationExits.id"),
      requiredString(row.stationId, "stationExits.stationId"),
      requiredString(row.exitNumber, "stationExits.exitNumber"),
      row.description ?? "",
      optionalLatitude(row.latitude, "stationExits.latitude"),
      optionalLongitude(row.longitude, "stationExits.longitude"),
      boolFlag(row.hasElevatorConnection, "stationExits.hasElevatorConnection"),
      row.sourceId ?? "",
      row.sourceSnapshotId ?? "",
      row.dataSourceType ?? "OFFICIAL_FILE",
      timestamp(row.lastVerifiedAt),
    ],
  );
  insertRows(
    database,
    "facilities",
    [
      "id",
      "station_id",
      "exit_id",
      "type",
      "name",
      "status",
      "floor_from",
      "floor_to",
      "description",
      "source_id",
      "source_snapshot_id",
      "provider_facility_ref",
      "provider_record_hash",
      "provenance_kind",
      "verified_at",
      "retrieved_at",
      "evidence_hash",
      "status_meaning",
      "operational_status",
      "installation_status",
      "confidence",
    ],
    pack.facilities ?? [],
    (row) => {
      const id = requiredString(row.id, "facilities.id");
      return [
        id,
        requiredString(row.stationId, "facilities.stationId"),
        row.exitId ?? null,
        requiredString(row.type, "facilities.type"),
        requiredString(row.name, "facilities.name"),
        row.status ?? "UNKNOWN",
        row.floorFrom ?? "",
        row.floorTo ?? "",
        row.description ?? "",
        productionFacilityString(row.sourceId, isProductionPack, "sourceId"),
        productionFacilityString(row.sourceSnapshotId, isProductionPack, "sourceSnapshotId"),
        productionFacilityString(row.providerFacilityRef, isProductionPack, "providerFacilityRef") || id,
        productionFacilityString(row.providerRecordHash, isProductionPack, "providerRecordHash"),
        productionFacilityString(row.provenanceKind, isProductionPack, "provenanceKind") || "UNKNOWN",
        productionFacilityTimestamp(row.verifiedAt ?? row.lastVerifiedAt, isProductionPack, "verifiedAt") ?? 0,
        productionFacilityTimestamp(row.retrievedAt, isProductionPack, "retrievedAt") ?? 0,
        productionFacilityString(row.evidenceHash, isProductionPack, "evidenceHash"),
        productionFacilityString(row.statusMeaning, isProductionPack, "statusMeaning"),
        facilityOperationalStatus(row, isProductionPack),
        facilityInstallationStatus(row, isProductionPack),
        row.confidence ?? 0,
      ];
    },
  );
  insertRows(
    database,
    "station_facility_evidence",
    [
      "station_id",
      "line_id",
      "facility_type",
      "evidence_kind",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "evidence_hash",
      "provenance_kind",
      "installation_status",
      "operational_status",
      "status_meaning",
      "confidence",
      "verified_at",
      "retrieved_at",
      "strict_route_eligible",
      "strict_route_eligible_reason",
    ],
    pack.stationFacilityEvidence ?? [],
    (row) => [
      requiredString(row.stationId, "stationFacilityEvidence.stationId"),
      requiredString(row.lineId, "stationFacilityEvidence.lineId"),
      requiredString(row.facilityType, "stationFacilityEvidence.facilityType"),
      requiredString(row.evidenceKind, "stationFacilityEvidence.evidenceKind"),
      requiredString(row.sourceId, "stationFacilityEvidence.sourceId"),
      requiredString(row.sourceSnapshotId, "stationFacilityEvidence.sourceSnapshotId"),
      requiredString(row.providerRecordHash, "stationFacilityEvidence.providerRecordHash"),
      requiredString(row.evidenceHash, "stationFacilityEvidence.evidenceHash"),
      requiredString(row.provenanceKind, "stationFacilityEvidence.provenanceKind"),
      row.installationStatus ?? "UNKNOWN",
      row.operationalStatus ?? "UNKNOWN",
      row.statusMeaning ?? "",
      row.confidence ?? 0,
      timestamp(row.verifiedAt) ?? 0,
      timestamp(row.retrievedAt) ?? 0,
      boolFlag(row.strictRouteEligible, "stationFacilityEvidence.strictRouteEligible"),
      row.strictRouteEligibleReason ?? "",
    ],
  );
  insertRows(
    database,
    "station_accessibility_summaries",
    ["station_id", "summary", "warning"],
    pack.stationAccessibilitySummaries ?? [],
    (row) => [
      requiredString(row.stationId, "stationAccessibilitySummaries.stationId"),
      requiredString(row.summary, "stationAccessibilitySummaries.summary"),
      row.warning ?? "",
    ],
  );
  insertRows(database, "internal_route_nodes", ["id", "station_id", "label", "node_type"], pack.internalRouteNodes ?? [], (row) => [
    requiredString(row.id, "internalRouteNodes.id"),
    requiredString(row.stationId, "internalRouteNodes.stationId"),
    requiredString(row.label, "internalRouteNodes.label"),
    requiredString(row.nodeType, "internalRouteNodes.nodeType"),
  ]);
  insertRows(
    database,
    "internal_route_edges",
    [
      "id",
      "from_node_id",
      "to_node_id",
      "edge_type",
      "distance_meters",
      "duration_seconds",
      "includes_stairs",
      "requires_elevator",
      "requires_escalator",
      "slope_level",
      "width_level",
      "reliability_score",
      "accessibility_status",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "provenance_kind",
      "verification_status",
      "facility_id",
      "last_verified_at",
      "evidence_hash",
      "instruction",
    ],
    pack.internalRouteEdges ?? [],
    (row) => [
      requiredString(row.id, "internalRouteEdges.id"),
      requiredString(row.fromNodeId, "internalRouteEdges.fromNodeId"),
      requiredString(row.toNodeId, "internalRouteEdges.toNodeId"),
      row.edgeType ?? "WALK",
      row.distanceMeters ?? 0,
      row.durationSeconds ?? 0,
      row.includesStairs ? 1 : 0,
      row.requiresElevator ? 1 : 0,
      row.requiresEscalator ? 1 : 0,
      row.slopeLevel ?? 1,
      row.widthLevel ?? 2,
      row.reliabilityScore ?? 100,
      normalizedAccessibilityStatus(row.accessibilityStatus, "internalRouteEdges.accessibilityStatus"),
      row.sourceId ?? "",
      row.sourceSnapshotId ?? "",
      row.providerRecordHash ?? "",
      row.provenanceKind ?? "UNKNOWN",
      row.verificationStatus ?? "UNKNOWN",
      row.facilityId ?? null,
      timestamp(row.verifiedAt ?? row.lastVerifiedAt) ?? 0,
      row.evidenceHash ?? "",
      row.instruction ?? "",
    ],
  );
  insertRows(
    database,
    "station_pathway_nodes",
    ["id", "station_id", "line_id", "node_type", "label", "level", "legacy_internal_route_node_id"],
    pack.stationPathwayNodes ?? [],
    (row) => [
      requiredString(row.id, "stationPathwayNodes.id"),
      requiredString(row.stationId, "stationPathwayNodes.stationId"),
      row.lineId ?? null,
      requiredString(row.nodeType, "stationPathwayNodes.nodeType"),
      requiredString(row.label, "stationPathwayNodes.label"),
      row.level ?? "",
      row.legacyInternalRouteNodeId ?? "",
    ],
  );
  insertRows(
    database,
    "station_pathway_edges",
    [
      "id",
      "from_node_id",
      "to_node_id",
      "edge_type",
      "duration_seconds",
      "distance_meters",
      "bidirectional",
      "includes_stairs",
      "requires_elevator",
      "requires_escalator",
      "level_from",
      "level_to",
      "requires_facility_id",
      "min_width_cm",
      "slope_percent",
      "vertical_meters",
      "reliability_score",
      "accessibility_status",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "provenance_kind",
      "verification_status",
      "last_verified_at",
      "evidence_hash",
      "instruction",
      "legacy_internal_route_edge_id",
    ],
    pack.stationPathwayEdges ?? [],
    (row) => [
      requiredString(row.id, "stationPathwayEdges.id"),
      requiredString(row.fromNodeId, "stationPathwayEdges.fromNodeId"),
      requiredString(row.toNodeId, "stationPathwayEdges.toNodeId"),
      row.edgeType ?? "WALK",
      row.durationSeconds ?? 0,
      row.distanceMeters ?? 0,
      boolFlag(row.bidirectional, "stationPathwayEdges.bidirectional"),
      boolFlag(row.includesStairs, "stationPathwayEdges.includesStairs"),
      boolFlag(row.requiresElevator, "stationPathwayEdges.requiresElevator"),
      boolFlag(row.requiresEscalator, "stationPathwayEdges.requiresEscalator"),
      row.levelFrom ?? "",
      row.levelTo ?? "",
      row.requiresFacilityId ?? null,
      row.minWidthCm ?? null,
      row.slopePercent ?? null,
      row.verticalMeters ?? null,
      row.reliabilityScore ?? 100,
      normalizedAccessibilityStatus(row.accessibilityStatus, "stationPathwayEdges.accessibilityStatus"),
      row.sourceId ?? "",
      row.sourceSnapshotId ?? "",
      row.providerRecordHash ?? "",
      row.provenanceKind ?? "UNKNOWN",
      row.verificationStatus ?? "UNKNOWN",
      timestamp(row.verifiedAt ?? row.lastVerifiedAt) ?? 0,
      row.evidenceHash ?? "",
      row.instruction ?? "",
      row.legacyInternalRouteEdgeId ?? "",
    ],
  );
  insertRows(
    database,
    "transfer_rules",
    [
      "id",
      "from_station_id",
      "from_line_id",
      "to_station_id",
      "to_line_id",
      "transfer_type",
      "min_transfer_seconds",
      "pathway_edge_id",
      "strict_step_free_pathway_edge_id",
      "source_id",
      "verification_status",
    ],
    [...(pack.transferRules ?? [])].sort(
      (a, b) =>
        (a.minTransferSeconds ?? 0) - (b.minTransferSeconds ?? 0) ||
        codepointCompare(String(a.id), String(b.id)),
    ),
    (row) => [
      requiredString(row.id, "transferRules.id"),
      requiredString(row.fromStationId, "transferRules.fromStationId"),
      requiredString(row.fromLineId, "transferRules.fromLineId"),
      requiredString(row.toStationId, "transferRules.toStationId"),
      requiredString(row.toLineId, "transferRules.toLineId"),
      row.transferType ?? "IN_STATION",
      row.minTransferSeconds ?? 0,
      row.pathwayEdgeId ?? null,
      row.strictStepFreePathwayEdgeId ?? null,
      row.sourceId ?? "",
      row.verificationStatus ?? "UNKNOWN",
    ],
  );
  insertRows(
    database,
    "station_car_door_hints",
    [
      "id",
      "station_id",
      "line_id",
      "direction",
      "target_facility_type",
      "car_number",
      "door_number",
      "source_id",
      "source_snapshot_id",
      "provider_record_hash",
      "provenance_kind",
      "verification_status",
      "last_verified_at",
      "evidence_hash",
    ],
    pack.stationCarDoorHints ?? [],
    (row) => {
      const provenanceKind =
        row.provenanceKind == null
          ? "UNKNOWN"
          : requiredString(row.provenanceKind, "stationCarDoorHints.provenanceKind");
      const isOfficial = provenanceKind === "OFFICIAL";
      return [
        requiredString(row.id, "stationCarDoorHints.id"),
        requiredString(row.stationId, "stationCarDoorHints.stationId"),
        requiredString(row.lineId, "stationCarDoorHints.lineId"),
        row.direction ?? "",
        requiredString(row.targetFacilityType, "stationCarDoorHints.targetFacilityType"),
        requiredInteger(row.carNumber, "stationCarDoorHints.carNumber"),
        requiredInteger(row.doorNumber, "stationCarDoorHints.doorNumber"),
        isOfficial ? requiredString(row.sourceId, "stationCarDoorHints.sourceId") : row.sourceId ?? "",
        isOfficial
          ? requiredString(row.sourceSnapshotId, "stationCarDoorHints.sourceSnapshotId")
          : row.sourceSnapshotId ?? "",
        isOfficial
          ? requiredString(row.providerRecordHash, "stationCarDoorHints.providerRecordHash")
          : row.providerRecordHash ?? "",
        provenanceKind,
        row.verificationStatus ?? "UNKNOWN",
        timestamp(row.verifiedAt ?? row.lastVerifiedAt) ?? 0,
        row.evidenceHash ?? "",
      ];
    },
  );
  insertRows(
    database,
    "data_quality_records",
    ["id", "target_type", "target_id", "quality_level", "checked_at"],
    pack.dataQualityRecords ?? [],
    (row) => [
      requiredString(row.id, "dataQualityRecords.id"),
      requiredString(row.targetType, "dataQualityRecords.targetType"),
      requiredString(row.targetId, "dataQualityRecords.targetId"),
      requiredString(row.qualityLevel, "dataQualityRecords.qualityLevel"),
      timestamp(row.checkedAt),
    ],
  );
}

function insertCongestionTables(database, pack, isProductionPack, repositoryRoot) {
  let congestionStats = pack.stationCongestionStats ?? [];
  let congestionSources = pack.stationCongestionSources ?? [];

  if (isProductionPack) {
    const { stats, sources } = loadSeoulMetroCongestionForBuild(repositoryRoot, pack);
    congestionStats = stats;
    congestionSources = sources;
  }

  assertCongestionRowsExistInPack(pack, congestionStats);

  insertRows(
    database,
    "station_congestion_sources",
    ["source_snapshot_id", "dataset_label", "captured_at", "attribution"],
    congestionSources,
    (row) => [
      requiredString(row.source_snapshot_id ?? row.sourceSnapshotId, "station_congestion_sources.source_snapshot_id"),
      requiredString(row.dataset_label ?? row.datasetLabel, "station_congestion_sources.dataset_label"),
      requiredString(row.captured_at ?? row.capturedAt, "station_congestion_sources.captured_at"),
      requiredString(row.attribution, "station_congestion_sources.attribution"),
    ],
  );

  insertRows(
    database,
    "station_congestion_stats",
    [
      "station_id",
      "line_id",
      "direction",
      "day_type",
      "slot_start_minute",
      "congestion_permille",
      "source_snapshot_id",
    ],
    congestionStats,
    (row) => [
      requiredString(row.station_id ?? row.stationId, "station_congestion_stats.station_id"),
      requiredString(row.line_id ?? row.lineId, "station_congestion_stats.line_id"),
      requiredString(row.direction, "station_congestion_stats.direction"),
      requiredString(row.day_type ?? row.dayType, "station_congestion_stats.day_type"),
      requiredInteger(row.slot_start_minute ?? row.slotStartMinute, "station_congestion_stats.slot_start_minute"),
      requiredNonNegativeInteger(row.congestion_permille ?? row.congestionPermille, "station_congestion_stats.congestion_permille"),
      requiredString(row.source_snapshot_id ?? row.sourceSnapshotId, "station_congestion_stats.source_snapshot_id"),
    ],
  );
}

export function buildSqlitePack(sqlitePath, schema, pack, officialOdFareAdmissions, { repositoryRoot = root } = {}) {
  const database = new DatabaseSync(sqlitePath);
  const isProductionPack = pack.artifactKind === "production";
  const networkEdges = routeGraphNetworkEdges(pack);
  try {
    database.exec(schema);
    database.exec("BEGIN IMMEDIATE");
    try {
      insertCoreCatalogAndGuideTables(database, pack);
      insertFareTables(database, pack, officialOdFareAdmissions);
      insertTransitScheduleTables(database, pack);
      insertRealtimeAndNetworkTables(database, pack, networkEdges);
      insertAccessibilityAndPathwayTables(database, pack, isProductionPack);
      insertCongestionTables(database, pack, isProductionPack, repositoryRoot);

      database.exec("COMMIT");
      // ponytail: ANALYZE/optimize statistics differ across SQLite builds; the release artifact must not embed them.
      database.exec("VACUUM");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}

function productionFacilityString(value, isProductionPack, field) {
  if (!isProductionPack) {
    return value ?? "";
  }
  return requiredString(value, `production facilities.${field}`);
}

function productionFacilityTimestamp(value, isProductionPack, field) {
  if (!isProductionPack) {
    return timestamp(value);
  }
  return timestamp(requiredString(value, `production facilities.${field}`));
}

function facilityOperationalStatus(row, isProductionPack) {
  if (isProductionPack) {
    return productionFacilityString(row.operationalStatus, isProductionPack, "operationalStatus");
  }
  if (row.operationalStatus) {
    return row.operationalStatus;
  }
  const status = String(row.status ?? "").toUpperCase();
  if (["NORMAL", "AVAILABLE", "IN_SERVICE", "OPERATING", "OPEN", "ADMIN_VERIFIED"].includes(status)) {
    return "AVAILABLE";
  }
  if (["BROKEN", "UNDER_CONSTRUCTION", "CLOSED", "UNAVAILABLE", "OUT_OF_SERVICE"].includes(status)) {
    return "UNAVAILABLE";
  }
  return "";
}

function facilityInstallationStatus(row, isProductionPack) {
  if (isProductionPack) {
    return productionFacilityString(row.installationStatus, isProductionPack, "installationStatus");
  }
  return row.installationStatus ?? "UNKNOWN";
}

function insertCatalogMetadata(database, pack) {
  const rows = [
    ["schemaVersion", pack.schemaVersion],
    ...Object.entries(pack.metadata ?? {}),
  ];
  const statement = database.prepare("INSERT INTO catalog_metadata (key, value, updated_at) VALUES (?, ?, ?)");
  const updatedAt = Date.UTC(2026, 5, 19) / 1000;
  for (const [key, value] of rows) {
    statement.run(key, String(value), updatedAt);
  }
}

function insertRows(database, table, columns, rows, mapRow) {
  const rowList = rows ?? [];
  const total = rowList.length;
  if (total === 0) return;

  const colCount = columns.length;
  const singlePlaceholder = `(${columns.map(() => "?").join(", ")})`;
  const singleStmt = database.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${singlePlaceholder}`,
  );

  const handleSingleError = (values, error) => {
    if (error instanceof Error && error.message.includes("FOREIGN KEY constraint failed")) {
      const rowIdentity = sha256(Buffer.from(canonicalJson({
        table,
        values: Object.fromEntries(columns.map((column, index) => [column, values[index]])),
      })));
      throw new Error(`SQLite foreign-key insert failed: ${table} row_sha256=${rowIdentity}: ${error.message}`);
    }
    throw error;
  };

  // 파라미터 상한(999) 내에서 배치 크기 결정 (최대 250행)
  const batchSize = Math.min(250, Math.floor(999 / colCount));

  if (total < 2 || batchSize < 2) {
    for (let i = 0; i < total; i += 1) {
      const values = mapRow(rowList[i]);
      try {
        singleStmt.run(...values);
      } catch (error) {
        handleSingleError(values, error);
      }
    }
    return;
  }

  const batchPlaceholders = Array(batchSize).fill(singlePlaceholder).join(", ");
  const batchStmt = database.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${batchPlaceholders}`,
  );

  let i = 0;
  const fullBatchesEnd = total - (total % batchSize);

  for (; i < fullBatchesEnd; i += batchSize) {
    const flatValues = [];
    const mappedRows = [];
    for (let j = 0; j < batchSize; j += 1) {
      const values = mapRow(rowList[i + j]);
      mappedRows.push(values);
      for (let k = 0; k < colCount; k += 1) {
        flatValues.push(values[k]);
      }
    }
    try {
      batchStmt.run(...flatValues);
    } catch (batchError) {
      for (let j = 0; j < batchSize; j += 1) {
        const values = mappedRows[j];
        try {
          singleStmt.run(...values);
        } catch (error) {
          handleSingleError(values, error);
        }
      }
      throw batchError;
    }
  }

  for (; i < total; i += 1) {
    const values = mapRow(rowList[i]);
    try {
      singleStmt.run(...values);
    } catch (error) {
      handleSingleError(values, error);
    }
  }
}
