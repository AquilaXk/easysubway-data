import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { expandExternalStopTimes } from "./lib/external-stop-times.mjs";
import { duplicateDepartureGroups } from "./lib/timetable-duplicate-departures.mjs";
import { canonicalJson } from "./lib/manifest-validation.mjs";
import { topologySnapshotFreshUntil } from "./lib/topology-freshness-cutover.mjs";
import { holidayCalendarViolations, retainedKasiHolidayDates } from "./lib/regional-timetable-integrator.mjs";
import { HOLIDAYS_2026 } from "./materialize-incheon-timetable.mjs";
import { CANDIDATE_INPUT_MANIFEST_PATH, assertCandidateInputsCurrent, createCandidateInputReader, parseCandidateInputManifest } from "./lib/candidate-input-bundle.mjs";
import { candidatePinnedJson, candidatePinnedReader } from "./test-fixtures/candidate-pinned-inputs.mjs";
import { collectKricStandardAccessibilityObservation } from "./collect-kric-accessibility-snapshots.mjs";

import { deriveFreshnessExpiresAt } from "./freshness-policy.mjs";
import { buildIncheonSnapshotLedgerRow, prepareIncheonDatapackSourceRegistration } from "./register-incheon-datapack-sources.mjs";
import { validateLineage } from "./source-snapshot-policy.mjs";
import { admitOutOfStationTransferLinks, rematerializeIncheonAccessibilityIntoFixture, resolveIncheonAccessibilityRematerialization, resolveKricEscalatorSnapshot, withCapitalKricFacilities, officialTransferEndpointRecords, packOutOfStationTransferLinks, applyMeasuredTransferTimePrecedence, assertCandidateClockAfterRawStorage, prepareNationwideCandidate, resolveSeoulMeasuredTransferMetrics, formatPlatformInfo, gwangjuFacilityState, regionalFacilityTypeCounts, busanFacilityState, officialTransferMetricsByDirection, resolveBusanTransferMetrics, resolveMolitTransferSnapshot, resolveNationwideCandidateInputSnapshots } from "./prepare-nationwide-candidate-run.mjs";
import { sha256 } from "../lib/hash.mjs";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
// #942: 후보 재현 검사는 커밋된 후보가 고정한 입력 바이트로 한다(원천만 등록한 PR에서도 같은 결과).
const pinnedRead = await candidatePinnedReader();

const WEEKDAY_FIELD_BY_UTC_DAY = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

// 휴일 = 토·일·공휴일(QA 2026-10-03). 공휴일에는 평일·토요일 서비스를 빼고(2), 휴일 서비스를 더한다(1).
// 휴일 서비스(일요일 운행)가 그 요일에 이미 운행하면 예외를 만들지 않는다. 인천 휴일 서비스만 원천 구현상
// (materialize-incheon-timetable.mjs) 이미 운행하는 날에도 공휴일마다 1행을 싣는다.
function expectedCalendarExceptions(calendar, holidayDates) {
  const isHoliday = calendar.sunday === true;
  const alwaysAddsHoliday = isHoliday && calendar.serviceId.startsWith("incheon-line");
  const rows = [];
  for (const date of holidayDates) {
    if (date < calendar.startDate || date > calendar.endDate) continue;
    const weekday = WEEKDAY_FIELD_BY_UTC_DAY[new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8))).getUTCDay()];
    if (!isHoliday && calendar[weekday]) rows.push({ serviceId: calendar.serviceId, date, exceptionType: 2 });
    if (isHoliday && (alwaysAddsHoliday || !calendar[weekday])) rows.push({ serviceId: calendar.serviceId, date, exceptionType: 1 });
  }
  return rows;
}

test("달력 예외 기대값 유도는 이동 창의 시작일과 끝날 공휴일을 모두 포함한다", () => {
  const window = { startDate: "20261012", endDate: "20261016" }; // 월~금
  const weekday = { serviceId: "w", monday: true, tuesday: true, wednesday: true, thursday: true, friday: true, saturday: false, sunday: false, ...window };
  const holiday = { serviceId: "h", monday: false, tuesday: false, wednesday: false, thursday: false, friday: false, saturday: true, sunday: true, ...window };
  const holidays = ["20261009", "20261012", "20261016", "20261017"]; // 창 밖 앞·시작일·끝날·창 밖 뒤
  assert.deepEqual(expectedCalendarExceptions(weekday, holidays).map(({ date, exceptionType }) => `${date}:${exceptionType}`), ["20261012:2", "20261016:2"]);
  assert.deepEqual(expectedCalendarExceptions(holiday, holidays).map(({ date, exceptionType }) => `${date}:${exceptionType}`), ["20261012:1", "20261016:1"]);
});

test("prepareNationwideCandidate enforces two-person rule strictly", async () => {
  // Missing requester
  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "",
        approvedBy: "approver-id",
      });
    },
    /DATAPACK_REQUESTED_BY/
  );

  // Missing approver
  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "requester-id",
        approvedBy: "",
      });
    },
    /DATAPACK_APPROVED_BY/
  );

  // Self-approval violation
  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "same-person",
        approvedBy: "same-person",
      });
    },
    /Two-person rule violation: requester and approver cannot be the same person/
  );

  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "   same-person   ",
        approvedBy: "same-person",
      });
    },
    /Two-person rule violation/
  );

  // Case-variation bypass check (e.g. aquila vs Aquila)
  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "aquila",
        approvedBy: "Aquila",
      });
    },
    /Two-person rule violation: requester and approver cannot be the same person/
  );

  await assert.rejects(
    async () => {
      await prepareNationwideCandidate({
        readRepositoryFile: pinnedRead,
        requestedBy: "   AQUILA   ",
        approvedBy: "aquila",
      });
    },
    /Two-person rule violation: requester and approver cannot be the same person/
  );
});

test("nationwide candidate preparation records genuine non-literal hashes and fail-closed evidence", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });
  const stationLineData = result.stationLineInput;
  const stationLineRaw = JSON.stringify(stationLineData);

  const fakeLiteralHashes = [
    sha256("facility-record-hash"),
    sha256("exit-record-hash"),
    sha256("transfer-record-hash"),
  ];

  // 1. Literal hashes must not exist anywhere in the JSON
  for (const literal of ["facility-record-hash", "exit-record-hash", "transfer-record-hash"]) {
    assert.strictEqual(
      stationLineRaw.includes(literal),
      false,
      `Raw station-line input must not contain literal string '${literal}'`
    );
  }

  // 2. Exactly 2,204 evidence rows (1,102 pairs * FACILITY·TRANSFER)
  // #873: 경로는 승강장(역-노선)에서 시작해 승강장에서 끝난다. EXIT 행은 원장 근거 없이 하드코딩한 PROVIDER_NO_DATA였으므로
  // 만들지 않는다. 출구·엘리베이터는 역 정보(station-elevator path)로만 제공한다.
  assert.strictEqual(stationLineData.evidenceRows.length, 2204);

  const facilityRows = stationLineData.evidenceRows.filter((r) => r.domain === "FACILITY");
  const exitRows = stationLineData.evidenceRows.filter((r) => r.domain === "EXIT");
  const transferRows = stationLineData.evidenceRows.filter((r) => r.domain === "TRANSFER");

  assert.strictEqual(facilityRows.length, 1102);
  assert.strictEqual(exitRows.length, 0);
  assert.strictEqual(transferRows.length, 1102);
  assert.strictEqual(stationLineData.evidenceRows.some((r) => r.sourceId === "kric-station-movement-standard"), false);
  assert.strictEqual(stationLineRaw.includes("EXIT_DATA_NOT_PROVIDED"), false);
  assert.strictEqual(stationLineRaw.includes("kric-station-movement-standard-20260904T172943075Z"), false);

  // None of the rows should match any fake literal hash
  for (const row of stationLineData.evidenceRows) {
    assert.strictEqual(
      fakeLiteralHashes.includes(row.providerRecordHash),
      false,
      `Row for station ${row.stationId} domain ${row.domain} contains fake literal hash`
    );
  }

  // 3. Exactly 639 unmapped stations in FACILITY must be fail-closed UNKNOWN with authentic freshUntil
  const unmappedFacility = facilityRows.filter(
    (r) => r.state === "UNKNOWN" && r.evidenceKind === "PROVIDER_NO_DATA" && r.evidenceReason === "FACILITY_DATA_NOT_PROVIDED"
  );
  assert.strictEqual(unmappedFacility.length, 639, "Exactly 639 unmapped stations must have FACILITY_DATA_NOT_PROVIDED");
  // freshUntil은 fan-in이 고른 KRIC 편의시설 원장 head의 신선도 만료다(#862: 고정 날짜 대신 커밋된 fan-in에서 읽는다).
  const committedFanIn = JSON.parse((await pinnedRead("tools/datapack/release/current-five-region-source-fan-in.json")).toString("utf8"));
  const kricConvenienceHead = committedFanIn.selectedSources.find(({ sourceId }) => sourceId === "kric-station-convenience-standard");
  for (const r of unmappedFacility) {
    assert.strictEqual(r.freshUntil, kricConvenienceHead.freshnessExpiresAt, "Unmapped facility must have genuine KRIC convenience freshUntil");
  }
  assert.strictEqual(
    stationLineRaw.includes("2027-07-13T00:00:00.000Z"),
    false,
    "Raw station-line input must not contain forged timestamp '2027-07-13T00:00:00.000Z'"
  );

  // Total FACILITY UNKNOWN = 641 (639 unmapped + 1 blocked capital station + 1 Gwangju Nokdong)
  const totalUnknownFacility = facilityRows.filter((r) => r.state === "UNKNOWN");
  assert.strictEqual(totalUnknownFacility.length, 641);
  // #862: 광주 녹동은 공식 엘리베이터·에스컬레이터 행이 없다(null). 휠체어리프트 0만으로 부재를 단정하지 않는다.
  const nokdong = facilityRows.find((r) => r.stationId === "station-73a324a117ea" && r.lineId === "line-e57a361e8892");
  assert.equal(nokdong.state, "UNKNOWN");
  assert.equal(nokdong.evidenceReason, "UNVERIFIED_PROVIDER_EVIDENCE_BLOCKED");

  // 5. TRANSFER domain distribution
  const transferNotApplicable = transferRows.filter(
    (r) => r.state === "NOT_APPLICABLE" && r.evidenceKind === "CURRENT_APPLICABILITY_RULE"
  );
  assert.strictEqual(transferNotApplicable.length, 798, "Single-line stations must be NOT_APPLICABLE");

  const transferUnknown = transferRows.filter(
    (r) => r.state === "UNKNOWN" && r.evidenceKind === "PROVIDER_NO_DATA" && r.evidenceReason === "TRANSFER_DATA_NOT_PROVIDED"
  );
  // #872 S2: 서울교통공사 환승 지표 끝점이 27에서 160으로 늘어 미측정 환승 역-노선이 251에서 118로 줄었다.
  // #876: 실측 환승시간 원천이 뒷받침하는 역내 환승 간선의 끝점 77칸이 닫혀 118에서 41로 줄었다.
  assert.strictEqual(transferUnknown.length, 41, "Unmeasured transfer stations must be UNKNOWN/PROVIDER_NO_DATA");

  const transferPresent = transferRows.filter(
    (r) => r.state === "VERIFIED_PRESENT" && r.evidenceKind === "OBSERVED"
  );
  assert.strictEqual(transferPresent.length, 186 + 77, "Measured transfer stations must be VERIFIED_PRESENT");
});

test("nationwide route edge input rejects fake constants and unverified outdoor links", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });

  const routeData = result.routeInput;

  const entries = routeData.routeEdges.filter((e) => e.edgeType === "ENTRY");
  const exits = routeData.routeEdges.filter((e) => e.edgeType === "EXIT");
  const inStationTransfers = routeData.routeEdges.filter((e) => e.edgeType === "IN_STATION_TRANSFER");
  const outOfStationTransfers = routeData.routeEdges.filter((e) => e.edgeType === "OUT_OF_STATION_TRANSFER");

  // 1. Total counts
  // #873: 경로는 승강장(역-노선)에서 시작해 승강장에서 끝난다. 역 단위 ENTRY/EXIT 간선은 만들지 않는다.
  assert.strictEqual(entries.length, 0);
  assert.strictEqual(exits.length, 0);
  assert.deepEqual(
    [...new Set(routeData.routeEdges.map((e) => e.edgeType))].sort(),
    ["IN_STATION_TRANSFER", "RIDE"],
  );
  // #872 S1(D1): 공식 지표가 없는 역내 환승은 0s/0m 행으로 두지 않고 뺀다.
  // #872 S2: 서울교통공사 지표가 1~8호선과 상대 노선 전체(102쌍, OFFICIAL 140·DERIVED_RECIPROCAL 64)로 넓어졌다.
  // #872 S3: 부산교통공사 원천의 1~4호선 내부 환승 6역 12방향(OFFICIAL)이 더해졌다.
  // #878: 서울교통공사 실측 환승시간만 있는 93방향(0초 1방향 제외)이 표준 보행속도 유도 거리로 더해졌다.
  assert.strictEqual(inStationTransfers.length, 216 + 93);
  // #872 후속(#866 D1 선행): 공식 근거가 없는 역 밖 환승(고정 거리·시간)은 route-edge 입력에 넣지 않는다.
  assert.strictEqual(outOfStationTransfers.length, 0);

  // 4. IN_STATION_TRANSFER: no fake 120s/50m uniform constants
  const uniformFakeTransfers = inStationTransfers.filter(
    (e) => e.durationSeconds === 120 && e.distanceMeters === 50
  );
  assert.strictEqual(uniformFakeTransfers.length, 0, "No transfer edge may have 120s/50m fake uniform constant");

  // 미측정 역내 환승(0s/0m)과 MOLIT 추정 공식 값은 없다. 남은 환승은 모두 공식 측정값(>0)이다.
  const zeroTransfers = inStationTransfers.filter((e) => e.durationSeconds === 0 && e.distanceMeters === 0);
  const measuredTransfers = inStationTransfers.filter((e) => e.durationSeconds > 0 && e.distanceMeters > 0);
  assert.strictEqual(zeroTransfers.length, 0);
  assert.strictEqual(measuredTransfers.length, 216 + 93);

  // 5. Canonical pack outdoor transfers must NOT have future timestamps or fabricated NO_STAIRS/AVAILABLE
  const canonicalPack = result.finalPack;
  const canonicalPackRaw = JSON.stringify(canonicalPack);
  assert.strictEqual(canonicalPackRaw.includes("1781568000"), false, "Must not contain fake future timestamp 1781568000");

  for (const link of canonicalPack.outOfStationTransferLinks) {
    assert.strictEqual(link.accessibilityStatus, "UNKNOWN");
    assert.strictEqual(link.stairAccessState, "UNKNOWN");
    assert.strictEqual(link.lastFieldVerifiedAt, undefined);
    assert.strictEqual(link.reliabilityScore, 0);
  }
});

test("prepareNationwideCandidate enforces fail-closed git provenance", async () => {
  const origGit = process.env.GIT_BIN;
  try {
    process.env.GIT_BIN = "false";
    await assert.rejects(
      async () => {
        await prepareNationwideCandidate({
          readRepositoryFile: pinnedRead,
          requestedBy: "operator-alice",
          approvedBy: "operator-bob",
        });
      },
      /Failed to resolve git HEAD commit/
    );

    process.env.GIT_BIN = "echo";
    await assert.rejects(
      async () => {
        await prepareNationwideCandidate({
          readRepositoryFile: pinnedRead,
          requestedBy: "operator-alice",
          approvedBy: "operator-bob",
        });
      },
      /Invalid git HEAD commit sha/
    );
  } finally {
    if (origGit) process.env.GIT_BIN = origGit;
    else delete process.env.GIT_BIN;
  }
});

test("prepareNationwideCandidate dynamically generates authentic nationwide candidate without synthetic schedules", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
  });

  assert.ok(result.preparationRelPath);
  assert.ok(result.nationwidePackRelPath);
  assert.ok(result.routeInputRelPath);
  assert.ok(result.stationLineInputRelPath);
  // #862: spec·request·hash evidence는 prepare가 아니라 build-nationwide-candidate.mjs --preparation이 만든다.
  assert.equal(Object.hasOwn(result, "buildSpecRelPath"), false);
  assert.equal(Object.hasOwn(result, "releaseRequestRelPath"), false);
  assert.equal(Object.hasOwn(result, "hashEvidenceRelPath"), false);

  // 1. Verify nationwide production pack
  const packRaw = await readFile(path.join(root, result.nationwidePackRelPath), "utf8");
  // #899: 공식 원천(수도권·인천) trip·stop_times는 팩이 sha로 결속한 외부 파일에 있다. 펼친 표로 센다.
  const packData = expandExternalStopTimes(JSON.parse(packRaw), { repositoryRoot: root });
  const pack = packData.packs[0];

  // Authentic routes across all nationwide operational scopes
  // #899: 4호선 2정차 pilot(route-seoul-4-up/down)은 KRIC 공식 수도권 시간표 13개 노선으로 교체됐다.
  // #903: 코레일 6개 노선(kric-korail)·KRIC 역별 5개 노선(kric-station)·대경선 상·하행 2개 route를 더한다.
  // #913: 광주 cyberstation route 1개 대신 KRIC 보관본 계약 route 4개(녹동↔평동 정·역방향, 중간 회차 포함)를 싣는다.
  assert.strictEqual(pack.transitRoutes.length, 42);
  const routeIds = new Set(pack.transitRoutes.map((r) => r.id));
  assert.ok(!routeIds.has("route-seoul-4-up"));
  assert.ok(!routeIds.has("route-seoul-4-down"));
  for (const routeKey of ["s1101", "s1102", "s1103", "s1104", "s1105", "s1106", "s1107", "s1108", "s1109", "i11d1", "l11ui", "l11sl", "i28a1"]) {
    assert.ok(routeIds.has(`route-kric-capital-${routeKey}`), routeKey);
  }
  assert.ok(routeIds.has("route-incheon-1-up"));
  assert.ok(routeIds.has("route-incheon-1-dn"));
  assert.ok(routeIds.has("route-incheon-2-up"));
  assert.ok(routeIds.has("route-incheon-2-dn"));
  assert.ok(routeIds.has("route-busan-line-1"));
  assert.ok(routeIds.has("route-busan-line-2"));
  assert.ok(routeIds.has("route-busan-line-3"));
  assert.ok(routeIds.has("route-busan-line-4"));
  assert.ok(routeIds.has("route-daegu-line-1"));
  assert.ok(routeIds.has("route-daegu-line-2"));
  assert.ok(routeIds.has("route-daegu-line-3"));
  assert.ok(routeIds.has("route-daejeon-line-1"));
  assert.equal(routeIds.has("route-gwangju-line-1"), false);
  assert.equal(pack.transitRoutes.filter(({ id }) => id.startsWith("route-S2901-")).length, 4);
  for (const routeKey of ["i41ws", "i41k2", "i28k1", "i4108", "i41k5", "i26k6"]) assert.ok(routeIds.has(`route-kric-korail-${routeKey}`), routeKey);
  for (const routeKey of ["a", "e1", "u1", "g1", "b1"]) assert.ok(routeIds.has(`route-kric-station-${routeKey}`), routeKey);

  // #903: 노선도의 전 노선이 출시 범위다(QA 결정 2026-10-03). 팩의 모든 노선에 공식 시간표 trip이 1건 이상 있어야 한다.
  const routeLine = new Map(pack.transitRoutes.map(({ id, lineId }) => [id, lineId]));
  const linesWithTrips = new Set(pack.transitTrips.map(({ routeId }) => routeLine.get(routeId)));
  assert.deepEqual(pack.lines.map(({ id }) => id).filter((lineId) => !linesWithTrips.has(lineId)).sort(), [], "every pack line must have at least one trip");

  // #913: 광주 1호선 시간표는 원천 만료(2026-07-21)가 지난 cyberstation snapshot이 아니라, 원장 head가 결속한
  // KRIC 보관본(kric-nationwide-timetable-file, retainedScheduleAdmissionEvidence)에서 나와야 한다.
  const inventoryForGwangju = JSON.parse((await pinnedRead("tools/datapack/source-inventory.json")).toString("utf8"));
  const retainedSnapshotId = inventoryForGwangju.sources.find(({ id }) => id === "kric-nationwide-timetable-file")
    .retainedScheduleAdmissionEvidence.snapshotId;
  const gwangjuRouteIds = new Set(pack.transitRoutes.filter(({ lineId }) => lineId === "line-e57a361e8892").map(({ id }) => id));
  const gwangjuTrips = pack.transitTrips.filter(({ routeId }) => gwangjuRouteIds.has(routeId));
  assert.ok(gwangjuTrips.length > 0);
  assert.deepEqual([...new Set(gwangjuTrips.map(({ sourceId, sourceSnapshotId }) => `${sourceId}|${sourceSnapshotId}`))],
    [`kric-nationwide-timetable-file|${retainedSnapshotId}`]);
  // 원천 서비스 구분대로 운행한다(QA 정책 2026-10-03): 평일·토요일·휴일 trip이 모두 실리고, 운행일 없는 서비스는 남지 않는다.
  const weekdayFlags = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const activeServiceIds = new Set([
    ...pack.serviceCalendars.filter((calendar) => weekdayFlags.some((day) => calendar[day] === true)).map(({ serviceId }) => serviceId),
    ...pack.serviceCalendarDates.filter(({ exceptionType }) => exceptionType === 1).map(({ serviceId }) => serviceId),
  ]);
  assert.deepEqual(pack.serviceCalendars.filter(({ serviceId }) => !activeServiceIds.has(serviceId)).map(({ serviceId }) => serviceId), []);
  const gwangjuTripsByService = Object.fromEntries([...new Set(gwangjuTrips.map(({ serviceId }) => serviceId))].sort()
    .map((serviceId) => [serviceId, gwangjuTrips.filter((trip) => trip.serviceId === serviceId).length]));
  assert.deepEqual(gwangjuTripsByService, { "service-S2901-토요일": 207, "service-S2901-평일": 240, "service-S2901-휴일": 203 });
  const daejeonTrips = pack.transitTrips.filter(({ routeId }) => routeId === "route-daejeon-line-1");
  assert.equal(daejeonTrips.length, 459);
  assert.deepEqual([...new Set(daejeonTrips.map(({ sourceId, sourceSnapshotId }) => `${sourceId}|${sourceSnapshotId}`))],
    [`kric-nationwide-timetable-file|${retainedSnapshotId}`]);
  const daejeonTripsByService = Object.fromEntries([...new Set(daejeonTrips.map(({ serviceId }) => serviceId))].sort()
    .map((serviceId) => [serviceId, daejeonTrips.filter((trip) => trip.serviceId === serviceId).length]));
  assert.deepEqual(daejeonTripsByService, { "daejeon-holiday-2026": 217, "daejeon-weekday-2026": 242 });
  const kricPackSource = pack.sourceInventory.filter(({ id }) => id === "kric-nationwide-timetable-file");
  assert.equal(kricPackSource.length, 1);
  assert.ok(kricPackSource[0].coverageScope.lineIds.includes("line-e57a361e8892"), "KRIC 팩 원천 범위에 광주 1호선이 있어야 한다");
  assert.ok(kricPackSource[0].coverageScope.lineIds.includes("line-7051a9c2525c"), "KRIC 팩 원천 범위에 대전 1호선이 있어야 한다");
  assert.ok(kricPackSource[0].coverageScope.regionIds.includes("gwangju"));
  assert.ok(kricPackSource[0].coverageScope.regionIds.includes("daejeon"));
  for (const retiredTimetableSource of ["gwangju-transportation-cyberstation-timetable", "daejeon-train-timetable"]) {
    for (const table of ["sourceInventory", "transitRoutes", "transitTrips", "transitStopTimes", "serviceCalendars", "serviceCalendarDates"]) {
      assert.equal(pack[table].filter((row) => row.sourceId === retiredTimetableSource || row.id === retiredTimetableSource).length, 0,
        `${table} must not cite ${retiredTimetableSource}`);
    }
  }

  // #903 리뷰 F1: prepare가 쓴 노선 보고서에서 급행 고정 집합(경춘 5·수인분당 22·경의중앙 28 trip)이 노선별로 적용됐는지 본다.
  // 고정 집합이 binding에 붙지 않으면 상한 5% 안의 노선(경춘·수인분당)은 미고정 격리로 조용히 통과하므로 여기서 막는다.
  const lineReport = JSON.parse(await readFile(path.join(root, "tools/datapack/release/nationwide-official-line-timetable-report.json"), "utf8"));
  const korailReport = lineReport.sources.find(({ name }) => name === "korail");
  const expressNote = "급행 정차·통과 구분 불가, #902에서 보강";
  const pinned = (rowCount, rowSetSha256) => ({ reason: "EXPRESS_STOP_PATTERN_UNRESOLVED", rowCount, rowSetSha256, note: expressNote });
  assert.deepEqual(Object.fromEntries(korailReport.lines.map(({ routeKey, pinnedQuarantine }) => [routeKey, pinnedQuarantine])), {
    I41WS: null,
    I41K2: pinned(5, "5934643bec13e0cd32aeb7c2ce8300478699abaa6a55da1fd49960a0da0b30a3"),
    I28K1: pinned(22, "e21e4cd62f74db32c0fa2b01813fe18f671d08ffc2cba86c2eb3c3e88f5e9f79"),
    I4108: pinned(28, "f4efb4e31fc9ebb2cb7c3e0ef14292b52ca8addbde5589ca99e5fc5d2755dee9"),
    I41K5: null,
    I26K6: null,
  });
  const stationLinesReport = lineReport.sources.find(({ sourceId }) => sourceId === "kric-subway-timetable-station-lines");
  assert.deepEqual(stationLinesReport.lines.map(({ pinnedQuarantine }) => pinnedQuarantine), [null, null, null, null, null]);

  // Zero synthetic trips manufactured by interval loop
  const syntheticTrips = pack.transitTrips.filter((t) => /trip-.*-(wd|hd)-\d+/.test(t.id));
  assert.strictEqual(syntheticTrips.length, 0, "Pack must contain 0 synthetic trips");
  // #855: 대전·광주 추정 종착역 정차 898개와 원천 정차 하나뿐인 녹동 출발 38개(격리 증거)가 빠진다.
  // #899: 4호선 pilot trip 466·정차 932·달력 2·달력 예외 28을 빼고 수도권 공식 trip 11,426·정차 319,526·
  // 달력 4·달력 예외 56을 더한다.
  // #903: 코레일 6개 노선 trip 2,117·정차 57,689, KRIC 역별 5개 노선 trip 3,956·정차 50,754,
  // 대경선 trip 194·정차 1,488, 달력 6·달력 예외 68을 더한다(기존 노선 건수는 그대로다).
  // #913: 광주 cyberstation 400 trip·7,187 정차 대신 KRIC 보관본 650 trip·12,429 정차.
  // 계약 창(20261003~20261010)에서 평일 240·토요일 207·휴일 203 trip이 운행하고, 명절 162 trip은 창 안 운행일이 없어 싣지 않는다.
  // 달력은 cyberstation 2개 대신 평일·토요일·휴일 3개, 예외 6행(10-03 토→휴일, 10-05·10-09 평일→휴일)이다.
  // #920: 1호선 주말 원천 중복 행 2개(512·514, 각 18정차)를 격리한다.
  // 대전 1호선은 역별 출발 시각만 주던 daejeon-train-timetable(460 trip·9,574 정차) 대신 KRIC 보관본 열차별 운행정보(459 trip·10,012 정차, 종착역 포함·시각 역전 1행 격리)로 싣는다.
  assert.strictEqual(pack.transitTrips.length, 26487, "Pack must contain exactly 26,487 authentic trips");
  assert.strictEqual(pack.transitStopTimes.length, 677558, "Pack must contain exactly 677,558 authentic stop times");
  assert.strictEqual(pack.serviceCalendars.length, 31);
  // #919: 부산 40·대구 노선별 40(×3)·대전 32, 모두 192행의 KASI 공휴일 예외를 더한다.
  // #938: 광주 보관본 계약 창이 20261004~20261011로 옮겨 10-03(토→휴일) 예외 2행이 창 밖으로 빠진다.
  // #971: 광주 보관본 계약 창이 20261006~20261013으로 옮겨 10-05(대체공휴일) 예외 4행이 창 밖으로 빠진다.
  // #1140: 달력 예외 기대값은 생산 팩의 예외 행이 아니라 보관된 KASI 공휴일 원문(retainedKasiHolidayDates)과
  // 각 서비스의 요일 정의·창에서 유도한다. 개수 리터럴이 없어 연도·창이 바뀌어도 고칠 곳이 없다.
  const holidayDates = retainedKasiHolidayDates();
  const holidayYear = holidayDates[0].slice(0, 4);
  assert.ok(holidayDates.every((date) => date.startsWith(holidayYear)), "KASI 보관본은 한 해 목록이어야 한다");
  const yearWindow = { startDate: `${holidayYear}0101`, endDate: `${holidayYear}1231` };
  // 이동 창 서비스는 광주 KRIC 보관본(service-S2901-*)과 코레일 계획 시간표뿐이다. 나머지는 모두 연간 창이어야 한다.
  const isMovingWindowCalendar = ({ serviceId, sourceId }) =>
    serviceId.startsWith("service-S2901-") || sourceId === "korail-metropolitan-planned-timetable";
  const movingCalendars = pack.serviceCalendars.filter(isMovingWindowCalendar);
  const yearWideCalendars = pack.serviceCalendars.filter((calendar) => !isMovingWindowCalendar(calendar));
  assert.deepEqual(movingCalendars.filter(({ serviceId }) => serviceId.startsWith("service-S2901-")).map(({ serviceId }) => serviceId).sort(),
    ["service-S2901-토요일", "service-S2901-평일", "service-S2901-휴일"]);
  assert.strictEqual(movingCalendars.filter(({ sourceId }) => sourceId === "korail-metropolitan-planned-timetable").length, 2);
  assert.ok(yearWideCalendars.length > 0);
  for (const calendar of yearWideCalendars) {
    assert.deepEqual({ startDate: calendar.startDate, endDate: calendar.endDate }, yearWindow, `${calendar.serviceId} 연간 창이 잘렸다`);
  }
  for (const calendar of movingCalendars) {
    assert.ok(calendar.startDate >= yearWindow.startDate && calendar.endDate <= yearWindow.endDate, `${calendar.serviceId} 이동 창이 해당 연도 밖이다`);
  }
  const expectedExceptions = pack.serviceCalendars.flatMap((calendar) => expectedCalendarExceptions(calendar, holidayDates));
  const exceptionKey = ({ serviceId, date, exceptionType }) => `${serviceId}|${date}|${exceptionType}`;
  assert.deepEqual(pack.serviceCalendarDates.map(exceptionKey).sort(), expectedExceptions.map(exceptionKey).sort());
  assert.strictEqual(pack.serviceCalendarDates.length, expectedExceptions.length);

  // Station car door hints expanded nationwide. #854·#856: 계약 밖 KRIC 행(문 번호 범위 밖 2행)은
  // 격리 증거로 옮겨지고 팩에 남은 행(433행)과 격리 행(2행)의 합은 격리 전 435행과 같다.
  const carDoorQuarantine = JSON.parse(await readFile(
    path.join(root, "tools/datapack/release/nationwide-car-door-hint-quarantine.json"),
    "utf8",
  ));
  assert.strictEqual(carDoorQuarantine.summary.quarantinedCount, 2);
  assert.strictEqual(pack.stationCarDoorHints.length, 433);
  assert.strictEqual(pack.stationCarDoorHints.length + carDoorQuarantine.summary.quarantinedCount, 435);
  assert.strictEqual(pack.minimumTableRows.station_car_door_hints, 433);

  // Platform info fully populated on all station lines
  const emptyPlatformLines = pack.stationLines.filter((sl) => !sl.platformInfo || sl.platformInfo.trim() === "");
  assert.strictEqual(emptyPlatformLines.length, 0, "All stationLines must have non-empty platformInfo");

  // 2. Verify candidate preparation provenance
  const prepRaw = await readFile(path.join(root, result.preparationRelPath), "utf8");
  const prep = JSON.parse(prepRaw);
  assert.match(prep.builderIdentity.gitSha, /^[0-9a-f]{40}$/);
  assert.notStrictEqual(prep.builderIdentity.gitSha, "d7fe7773528239e27e3788679d1b46b813cce046");
  // #1069: 이 호출이 만든 준비 결과는 넘긴 승인 역할을 담고, 커밋된 준비 산출물은 같은 후보의 release request가 결속한 역할을 담는다.
  // 후보는 사람 역할(seq128 이전)이나 정기 역할(datapack-scheduled-refresh)로 만들어지므로 커밋된 역할을 상수로 박지 않는다.
  assert.strictEqual(result.preparation.authority.requestedBy, "data-operator-lead");
  assert.strictEqual(result.preparation.authority.approvedBy, "data-release-authority");
  const committedRequest = JSON.parse((await pinnedRead("tools/datapack/release/release-request.json")).toString("utf8"));
  assert.strictEqual(prep.authority.requestedBy, committedRequest.requestedBy);
  assert.strictEqual(prep.authority.approvedBy, committedRequest.approvedBy);

  // 3. 준비 결과가 후보 생성기에 넘길 팩·입력 파일을 정확히 가리킨다.
  assert.strictEqual(prep.materialization.fixturePath, result.nationwidePackRelPath);
  assert.strictEqual(prep.stationLineInput.path, result.stationLineInputRelPath);
  assert.strictEqual(prep.stationLineInput.sha256,
    sha256(await readFile(path.join(root, result.stationLineInputRelPath))));
  assert.strictEqual(prep.routeEdgeInput.sha256,
    sha256(await readFile(path.join(root, result.routeInputRelPath))));
});

test("formatPlatformInfo normalizes KRIC and regional platform metadata to canonical JSON", () => {
  // 1. Empty/falsy/primitive edge cases
  assert.strictEqual(formatPlatformInfo(null), "");
  assert.strictEqual(formatPlatformInfo(undefined), "");
  assert.strictEqual(formatPlatformInfo({}), "");
  assert.strictEqual(formatPlatformInfo([]), "");
  assert.strictEqual(formatPlatformInfo(123), "");
  assert.strictEqual(formatPlatformInfo(true), "");
  assert.strictEqual(formatPlatformInfo(false), "");
  assert.strictEqual(formatPlatformInfo({ unknownField: "ignore" }), "");

  // 2. Existing string preserved
  assert.strictEqual(formatPlatformInfo("당고개 방면 / 오이도 방면"), "당고개 방면 / 오이도 방면");

  // 3. KRIC stPlf field names
  const kricRaw = {
    plfCplFlg: "Y",
    plfTpNm: "상대식",
    scrCharExt: "10",
    sfFotExt: "200",
  };
  const expectedKric = JSON.stringify({
    oppositeCrossing: "Y",
    platformType: "상대식",
    screenDoor: "10",
    safetyGap: "200",
  });
  assert.strictEqual(formatPlatformInfo(kricRaw), expectedKric);

  // 4. Regional agency field names (e.g. Daejeon)
  const regionalRaw = {
    opposite_side: "가능",
    unload_door: "오른쪽",
    platform: "상대식",
    screen_door: "설치",
  };
  const expectedRegional = JSON.stringify({
    oppositeCrossing: "Y",
    platformType: "상대식",
    screenDoor: "설치",
    unloadDoor: "오른쪽",
  });
  assert.strictEqual(formatPlatformInfo(regionalRaw), expectedRegional);

  // 5. Canonical field names and boolean conversions
  const canonical = {
    oppositeCrossing: "N",
    platformType: "섬식",
    unloadDoor: "LEFT",
  };
  assert.strictEqual(formatPlatformInfo(canonical), JSON.stringify(canonical));

  const booleanCrossing = {
    oppositeCrossing: true,
  };
  assert.strictEqual(formatPlatformInfo(booleanCrossing), JSON.stringify({ oppositeCrossing: "Y" }));
});

test("prepareNationwideCandidate binds platform metadata onto stationLines", async () => {
  const sampleMap = new Map([
    ["station-00089f8f97de:line-558d0bd8312d", { plfCplFlg: "Y", plfTpNm: "상대식", scrCharExt: "10" }],
  ]);

  const rawBefore = await readFile(path.join(root, "tools/datapack/release/nationwide-production-canonical-pack.json"), "utf8");

  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    platformInfoMap: sampleMap,
    writeFiles: false,
  });

  const pack = result.finalPack;
  // #919: 조립한 전국 팩은 KASI 공휴일마다 모든 노선에서 휴일(또는 명절) 달력만 운행한다.
  // 리뷰 F2(#922): 불변식은 통합기에 넘긴 목록이 아니라 보관된 KASI 원문에서 따로 도출한 집합과 비교한다.
  assert.deepEqual(holidayCalendarViolations({ ...pack, holidayDates: retainedKasiHolidayDates() }), []);
  // #920: 조립한 전국 팩에는 같은 달력·노선·역·출발 시각·다음 역·종착역 trip 묶음이 없다(1호선 주말 512·514 중복 행 제외).
  assert.deepEqual(duplicateDepartureGroups(pack), []);
  const targetLine = pack.stationLines.find(
    (sl) => sl.stationId === "station-00089f8f97de" && sl.lineId === "line-558d0bd8312d"
  );
  assert.ok(targetLine, "Target stationLine must exist");
  assert.strictEqual(
    targetLine.platformInfo,
    JSON.stringify({ oppositeCrossing: "Y", platformType: "상대식", screenDoor: "10" })
  );

  // Assert that on-disk canonical pack was not mutated by test execution
  const rawAfter = await readFile(path.join(root, result.nationwidePackRelPath), "utf8");
  assert.strictEqual(rawAfter, rawBefore, "On-disk release pack must remain unpolluted by test run");

  const canonicalOnDisk = JSON.parse(rawAfter).packs[0];
  const diskLine = canonicalOnDisk.stationLines.find(
    (sl) => sl.stationId === "station-00089f8f97de" && sl.lineId === "line-558d0bd8312d"
  );
  assert.notStrictEqual(diskLine.platformInfo, targetLine.platformInfo, "On-disk release pack must not contain sampleMap override");
});



// #862 결정 #15: 후보 입력 snapshot은 고정 경로가 아니라 원장 head(+ fan-in 선택)에서 고른다.
async function committedSelectionInputs() {
  return selectionInputsFrom(pinnedRead);
}

async function selectionInputsFrom(read) {
  const readJson = async (relative) => JSON.parse(await read(relative));
  return {
    sourceInventory: await readJson("tools/datapack/source-inventory.json"),
    sourceSnapshots: await readJson("tools/datapack/release/source-snapshots.json"),
    fanIn: await readJson("tools/datapack/release/current-five-region-source-fan-in.json"),
    freshnessPolicy: await readJson("release/product-gates/datapack-freshness-sla.json"),
    readSourceBytes: read,
  };
}

// #942: 원천 등록 PR은 후보를 다시 만들지 않는다. 그 PR에서도 커밋된 후보는 자기가 고정한 입력으로 재현돼야 하고,
// 후보가 현재 head를 가리키는지(currency)는 RC·publish 게이트가 따로 실패로 드러낸다.
test("#942 원천만 새 head로 등록한 PR에서도 후보 입력 선택은 후보가 고정한 입력으로 재현되고 currency 검사만 실패한다", async () => {
  const manifest = parseCandidateInputManifest(await readFile(path.join(root, CANDIDATE_INPUT_MANIFEST_PATH)));
  const ledgerPath = "tools/datapack/release/source-snapshots.json";
  // 후보 시점 바이트에서 출발해, 원장만 새 head로 바뀐 PR을 흉내 낸다(이 PR이 실제로 원천을 등록했어도 결과가 같다).
  const pinnedLedger = await pinnedRead(ledgerPath);
  const ledger = JSON.parse(pinnedLedger);
  const head = ledger.filter(({ sourceId }) => sourceId === "busan-transportation-timetable").at(-1);
  assert.ok(head);
  const advancedLedger = Buffer.from(`${JSON.stringify([
    ...ledger,
    { ...head, snapshotId: `${head.snapshotId}-next`, previousSnapshotId: head.snapshotId },
  ], null, 2)}\n`);
  const readLocal = (relative) => (relative === ledgerPath ? Promise.resolve(advancedLedger) : pinnedRead(relative));
  // 작업 트리를 그대로 읽으면 새 head 때문에 후보 입력 선택이 실패한다(현재 PR CI가 막히는 원인).
  await assert.rejects(resolveNationwideCandidateInputSnapshots(await selectionInputsFrom(readLocal)),
    /fan-in selection does not match ledger head for busan-transportation-timetable/);
  const fetched = [];
  // 받은 바이트는 sha256 디스크 캐시를 공유하므로, 받기 횟수를 단언하는 이 테스트는 빈 캐시 디렉터리를 쓴다.
  const cacheDirectory = mkdtempSync(path.join(os.tmpdir(), "candidate-input-cache-prepare-test-"));
  process.once("exit", () => rmSync(cacheDirectory, { recursive: true, force: true }));
  const read = createCandidateInputReader({
    manifest,
    readLocal,
    cacheDirectory,
    baseUrl: "https://objects.example.test/o",
    fetchImpl: async (url) => {
      fetched.push(url);
      return url.endsWith(`/candidate-inputs/sha256/${sha256(pinnedLedger)}`)
        ? new Response(pinnedLedger, { status: 200 })
        : new Response("missing", { status: 404 });
    },
  });
  const selected = await resolveNationwideCandidateInputSnapshots(await selectionInputsFrom(read));
  assert.equal(Object.keys(selected).length, 18);
  for (const { path: selectedPath, bytes } of Object.values(selected)) {
    const pinned = manifest.files.find((entry) => entry.path === selectedPath);
    assert.ok(pinned, selectedPath);
    assert.equal(sha256(bytes), pinned.sha256, selectedPath);
  }
  assert.deepEqual(fetched, [`https://objects.example.test/o/candidate-inputs/sha256/${sha256(pinnedLedger)}`]);
  await assert.rejects(assertCandidateInputsCurrent({ manifest, readLocal }), /CANDIDATE_INPUT_STALE: tools\/datapack\/release\/source-snapshots.json/);
});

// 커밋된 후보(2026-10-01 재생성)의 시계는 인천 station-info(route_graph_topology, P1D) 창 안이다.
// 선택 규칙만 보는 테스트는 커밋된 시계를 그대로 쓴다.
async function committedSelectionInputsWithinIncheonWindow() {
  return committedSelectionInputs();
}

// #1053: 후보 입력 18개의 snapshot id는 커밋된 후보가 고정한 입력 매니페스트(nationwide-candidate-input-manifest.json)에서 유도한다.
// 예전에는 seq128의 id를 하드코딩했다. 후보를 다시 만들 때마다 사람이 고쳐야 해서 자동 후보 PR이 required-pr에서 항상 막혔다.
// "원천 id가 바뀌면 드러나게 한다"는 의도는 이제 다음에서 보장된다.
//   1) 바뀐 id는 후보 PR diff(매니페스트·fan-in·원장)와 자동 병합 증거 블록에 드러난다.
//   2) 유도한 값은 선택 함수와 독립인 증인과 대조한다: 원장 head(원장 선택 입력)와 inventory admission evidence(증거 선택 입력).
//      선택 함수 결과가 매니페스트와 어긋나거나 head·증거와 어긋나면 실패하므로 매니페스트만 믿는 순환 검증이 아니다.
//   3) release의 head 일치 검사(validate-candidate-source-set.mjs 114행)는 그대로다.
// 키는 시간에 따라 변하지 않는 선택 구조(키 → 원천 snapshot 파일 접두사)이고, snapshot id 자체는 어디에도 적지 않는다.
const COMMITTED_INPUT_SOURCE_PREFIXES = Object.freeze({
  incheonTopology: "incheon-transit-station-info-",
  incheonLine1: "incheon-line1-train-timetable-",
  incheonLine2: "incheon-line2-train-timetable-",
  busanAccessibility: "busan-transportation-accessibility-",
  daeguAccessibility: "daegu-transportation-accessibility-",
  daejeonAccessibility: "daejeon-transportation-accessibility-",
  gwangjuAccessibility: "gwangju-transportation-accessibility-",
  kricConvenience: "kric-station-convenience-standard-",
  busanTimetable: "busan-transportation-timetable-",
  daeguTimetable1: "daegu-line1-train-timetable-",
  daeguTimetable2: "daegu-line2-train-timetable-",
  daeguTimetable3: "daegu-line3-train-timetable-",
  daejeonTimetable: "kric-nationwide-timetable-file-daejeon-",
  capitalTimetable: "kric-nationwide-timetable-file-capital-",
  // #903: 코레일 6개 노선 projection, 대경선 계획 시각표, KRIC 역별 시간표 5개 노선
  korailTimetable: "kric-nationwide-timetable-file-korail-",
  daegyeongTimetable: "korail-metropolitan-planned-timetable-",
  stationLinesTimetable: "kric-subway-timetable-station-lines-",
  // #913: 광주 1호선은 KRIC 보관본 head의 계약 노선 projection이다.
  gwangjuTimetable: "kric-nationwide-timetable-file-gwangju-",
});

const SOURCE_SNAPSHOT_FILE = /^tools\/datapack\/sources\/(.+)\.json$/u;
const committedInputManifest = parseCandidateInputManifest(await readFile(path.join(root, CANDIDATE_INPUT_MANIFEST_PATH)));

// 접두사마다 커밋된 후보 입력 파일이 정확히 하나여야 한다(.receipt.json은 snapshot이 아니다).
const COMMITTED_INPUT_SNAPSHOT_IDS = Object.freeze(Object.fromEntries(
  Object.entries(COMMITTED_INPUT_SOURCE_PREFIXES).map(([key, prefix]) => {
    const ids = committedInputManifest.files
      .map(({ path: relative }) => SOURCE_SNAPSHOT_FILE.exec(relative)?.[1])
      .filter((id) => id !== undefined && id.startsWith(prefix) && !id.endsWith(".receipt"));
    assert.equal(ids.length, 1, `${key}: 후보 입력 매니페스트에 ${prefix}* snapshot이 정확히 하나여야 한다(${ids.join(", ")})`);
    return [key, ids[0]];
  }),
));

// #1053 리뷰 F1: 독립 증인은 데이터가 아니라 key 종류로 가른다. 두 집합은 서로소이고 합치면 후보 입력 key 전체다.
// - 원장 선택 key: 반드시 원장 terminal head이고 fan-in 선택 행이 있어야 한다(fan-in 행이 없다고 다른 증인으로 넘어가지 않는다).
// - 증거 선택 key: inventory의 지정된 증거 필드 하나만 대조한다. 다른 증거 객체의 snapshot은 증인이 아니다.
const LEDGER_SELECTED_INPUT_KEYS = Object.freeze([
  "busanAccessibility", "daeguAccessibility", "daejeonAccessibility", "gwangjuAccessibility", "kricConvenience",
  "busanTimetable", "daeguTimetable1", "daeguTimetable2", "daeguTimetable3",
  "daegyeongTimetable", "stationLinesTimetable",
]);
const EVIDENCE_SELECTED_INPUT_FIELDS = Object.freeze({
  incheonTopology: "topologyAdmissionEvidence",
  incheonLine1: "scheduleAdmissionEvidence",
  incheonLine2: "scheduleAdmissionEvidence",
  capitalTimetable: "capitalScheduleAdmissionEvidence",
  korailTimetable: "korailScheduleAdmissionEvidence",
  gwangjuTimetable: "retainedGwangjuProjectionEvidence",
  daejeonTimetable: "retainedDaejeonProjectionEvidence",
});

function assertSelectedInputWitnesses({ key, entry, inputs }) {
  const sourceRows = (sourceId) => inputs.sourceSnapshots.filter((row) => row.sourceId === sourceId);
  const terminalHeads = (sourceId) => {
    const rows = sourceRows(sourceId);
    return rows.filter((row) => !rows.some((other) => other.previousSnapshotId === row.snapshotId)).map((row) => row.snapshotId);
  };
  if (LEDGER_SELECTED_INPUT_KEYS.includes(key)) {
    assert.deepEqual(terminalHeads(entry.sourceId), [entry.snapshotId], `${key}: 원장 terminal head여야 한다`);
    const fanInRows = inputs.fanIn.selectedSources.filter((row) => row.sourceId === entry.sourceId);
    assert.equal(fanInRows.length, 1, `${key}: fan-in 선택 행`);
    assert.equal(fanInRows[0].snapshotId, entry.snapshotId, `${key}: fan-in 선택`);
    assert.equal(entry.freshnessExpiresAt, fanInRows[0].freshnessExpiresAt, `${key}: fan-in 만료`);
    return;
  }
  const field = EVIDENCE_SELECTED_INPUT_FIELDS[key];
  assert.ok(field, `${key}: 원장 선택도 증거 선택도 아닌 key`);
  const source = inputs.sourceInventory.sources.find(({ id }) => id === entry.sourceId);
  assert.equal(source?.[field]?.snapshotId, entry.snapshotId, `${key}: inventory ${field}`);
  if (key === "gwangjuTimetable" || key === "daejeonTimetable") {
    // 광주·대전 projection은 보관본 head에서 만든 것이다. 보관본 snapshot은 원장 terminal head여야 한다.
    assert.deepEqual(terminalHeads(entry.sourceId), [entry.retainedSnapshotId], `${key}: 보관본 원장 terminal head`);
  }
}

test("후보 입력 key는 원장 선택과 증거 선택으로 빠짐없이 나뉜다", () => {
  const ledgerKeys = new Set(LEDGER_SELECTED_INPUT_KEYS);
  const evidenceKeys = Object.keys(EVIDENCE_SELECTED_INPUT_FIELDS);
  assert.equal(evidenceKeys.some((key) => ledgerKeys.has(key)), false);
  assert.deepEqual([...ledgerKeys, ...evidenceKeys].sort(), Object.keys(COMMITTED_INPUT_SOURCE_PREFIXES).sort());
});

test("후보 입력 선택은 커밋된 원장 head·inventory evidence에서 현재 입력 18개를 고른다", async () => {
  const selected = await resolveNationwideCandidateInputSnapshots(await committedSelectionInputsWithinIncheonWindow());
  assert.deepEqual(Object.keys(selected).sort(), Object.keys(COMMITTED_INPUT_SNAPSHOT_IDS).sort());
  const inputs = await committedSelectionInputsWithinIncheonWindow();
  for (const [key, snapshotId] of Object.entries(COMMITTED_INPUT_SNAPSHOT_IDS)) {
    assert.equal(selected[key].snapshotId, snapshotId, key);
    assert.equal(selected[key].path, `tools/datapack/sources/${snapshotId}.json`, key);
    assert.ok(Buffer.isBuffer(selected[key].bytes), key);
    // 매니페스트에서 유도한 값을 key 종류별 독립 증인과 대조한다(순환 검증 방지).
    const pinned = committedInputManifest.files.find((entry) => entry.path === selected[key].path);
    assert.ok(pinned, `${key}: 후보 입력 매니페스트에 선택 경로가 있어야 한다`);
    assert.equal(sha256(selected[key].bytes), pinned.sha256, key);
    assertSelectedInputWitnesses({ key, entry: selected[key], inputs });
  }
});

// 증인 자체의 반례: production 선택 검사를 거치지 않고 증인에 stale 선택을 직접 넣어 먼저 잡히는지 본다.
test("증인은 원장 key가 stale snapshot을 고르거나 증거 key가 다른 증거 객체의 snapshot을 고르면 거부한다(#1053 리뷰 F1)", async () => {
  const inputs = await committedSelectionInputsWithinIncheonWindow();
  const selected = await resolveNationwideCandidateInputSnapshots(inputs);
  for (const key of LEDGER_SELECTED_INPUT_KEYS) assert.doesNotThrow(() => assertSelectedInputWitnesses({ key, entry: selected[key], inputs }), key);
  for (const key of Object.keys(EVIDENCE_SELECTED_INPUT_FIELDS)) assert.doesNotThrow(() => assertSelectedInputWitnesses({ key, entry: selected[key], inputs }), key);

  // 원장 key가 head의 직전 snapshot을 고른다. 원장 행에 뒤따르는 행이 있으므로 head가 아니다.
  const stale = (sourceId) => {
    const rows = inputs.sourceSnapshots.filter((row) => row.sourceId === sourceId);
    const head = rows.find((row) => !rows.some((other) => other.previousSnapshotId === row.snapshotId));
    return rows.find((row) => row.snapshotId === head.previousSnapshotId);
  };
  const predecessor = stale("kric-station-convenience-standard");
  assert.ok(predecessor, "kric 원장에는 head 직전 행이 있다");
  assert.throws(() => assertSelectedInputWitnesses({ key: "kricConvenience", entry: { ...selected.kricConvenience, snapshotId: predecessor.snapshotId }, inputs }),
    /원장 terminal head여야 한다/u);
  // 원장 key는 fan-in 행이 없다고 다른 증인으로 넘어가지 않는다.
  const noFanIn = { ...inputs, fanIn: { ...inputs.fanIn, selectedSources: inputs.fanIn.selectedSources.filter((row) => row.sourceId !== "busan-transportation-accessibility") } };
  assert.throws(() => assertSelectedInputWitnesses({ key: "busanAccessibility", entry: selected.busanAccessibility, inputs: noFanIn }), /fan-in 선택 행/u);

  // 증거 key가 같은 원천의 다른 증거 객체의 snapshot을 고른다(지정 필드 하나만 증인이다).
  const other = { ...inputs, sourceInventory: structuredClone(inputs.sourceInventory) };
  const station = other.sourceInventory.sources.find(({ id }) => id === "incheon-transit-station-info");
  station.routeMapAdmissionEvidence = { ...station.routeMapAdmissionEvidence, snapshotId: "incheon-transit-station-info-other-evidence" };
  assert.throws(() => assertSelectedInputWitnesses({
    key: "incheonTopology", entry: { ...selected.incheonTopology, snapshotId: "incheon-transit-station-info-other-evidence" }, inputs: other,
  }), /inventory topologyAdmissionEvidence/u);
  const capitalOther = { ...inputs, sourceInventory: structuredClone(inputs.sourceInventory) };
  const kric = capitalOther.sourceInventory.sources.find(({ id }) => id === "kric-nationwide-timetable-file");
  assert.throws(() => assertSelectedInputWitnesses({
    key: "capitalTimetable", entry: { ...selected.capitalTimetable, snapshotId: kric.korailScheduleAdmissionEvidence.snapshotId }, inputs: capitalOther,
  }), /inventory capitalScheduleAdmissionEvidence/u);
});

test("원장 head가 새 snapshot으로 이어지면 코드 수정 없이 새 입력을 고른다", async () => {
  const inputs = await committedSelectionInputsWithinIncheonWindow();
  const sourceId = "busan-transportation-accessibility";
  const headId = inputs.fanIn.selectedSources.find((row) => row.sourceId === sourceId).snapshotId;
  const previous = inputs.sourceSnapshots.find((row) => row.snapshotId === headId);
  const successorId = `${sourceId}-successor-20260930`;
  const successorPath = `tools/datapack/sources/${successorId}.json`;
  const successorBytes = Buffer.from(JSON.stringify({ sourceId, rawSha256: "f".repeat(64), rows: [] }));
  inputs.sourceSnapshots.push({ ...previous, snapshotId: successorId, previousSnapshotId: previous.snapshotId, rawSha256: "f".repeat(64) });
  const source = inputs.sourceInventory.sources.find(({ id }) => id === sourceId);
  source.accessibilityAdmissionEvidence = { ...source.accessibilityAdmissionEvidence, snapshotId: successorId, snapshotPath: successorPath, rawSha256: "f".repeat(64) };
  const selectedSource = inputs.fanIn.selectedSources.find((row) => row.sourceId === sourceId);
  selectedSource.snapshotId = successorId;
  const readCommitted = inputs.readSourceBytes;
  inputs.readSourceBytes = async (relative) => relative === successorPath ? successorBytes : readCommitted(relative);

  const selected = await resolveNationwideCandidateInputSnapshots(inputs);
  assert.equal(selected.busanAccessibility.snapshotId, successorId);
  assert.equal(selected.busanAccessibility.path, successorPath);
  assert.deepEqual(selected.busanAccessibility.bytes, successorBytes);
});

test("후보 입력 head가 없거나 모호하거나 만료됐거나 fan-in과 다르면 명시적으로 실패한다", async () => {
  const missing = await committedSelectionInputs();
  missing.sourceSnapshots = missing.sourceSnapshots.filter(({ sourceId }) => sourceId !== "daegu-line1-train-timetable");
  await assert.rejects(resolveNationwideCandidateInputSnapshots(missing), /terminal snapshot head missing for daegu-line1-train-timetable/);

  const ambiguous = await committedSelectionInputs();
  const busanTimetable = ambiguous.sourceSnapshots.find(({ sourceId }) => sourceId === "busan-transportation-timetable");
  ambiguous.sourceSnapshots.push({ ...busanTimetable, snapshotId: "busan-transportation-timetable-fork", previousSnapshotId: null });
  await assert.rejects(resolveNationwideCandidateInputSnapshots(ambiguous), /terminal snapshot head mismatch for busan-transportation-timetable/);

  const expired = await committedSelectionInputs();
  expired.fanIn.selectedSources.find(({ sourceId }) => sourceId === "kric-station-convenience-standard")
    .freshnessExpiresAt = expired.fanIn.evaluatedAt;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(expired), /nationwide candidate input is expired for kric-station-convenience-standard/);

  const unselected = await committedSelectionInputs();
  unselected.fanIn.selectedSources = unselected.fanIn.selectedSources.filter(({ sourceId }) => sourceId !== "daegu-line2-train-timetable");
  await assert.rejects(resolveNationwideCandidateInputSnapshots(unselected), /not selected by fan-in for daegu-line2-train-timetable/);

  const diverged = await committedSelectionInputs();
  diverged.fanIn.selectedSources.find(({ sourceId }) => sourceId === "gwangju-transportation-accessibility")
    .snapshotId = "gwangju-transportation-accessibility-older";
  await assert.rejects(resolveNationwideCandidateInputSnapshots(diverged), /fan-in selection does not match ledger head for gwangju-transportation-accessibility/);
});

test("인천 입력은 정책 클래스로 유도한 신선도가 후보 시계 이전이면 만료로 실패한다(#862 3c)", async () => {
  const syncIncheonLedgerCapturedAt = (inputs, sourceId, sourceClassId, capturedAt) => {
    const freshnessExpiresAt = deriveFreshnessExpiresAt({
      policy: inputs.freshnessPolicy,
      sourceClassId,
      basisAt: capturedAt,
      evaluationAt: inputs.fanIn.evaluatedAt,
    });
    const headId = validateLineage(inputs.sourceSnapshots).headsBySource[sourceId];
    const row = headId ? inputs.sourceSnapshots.find((entry) => entry.snapshotId === headId) : null;
    if (row) {
      row.capturedAt = capturedAt;
      row.retrievedAt = capturedAt;
      row.freshnessExpiresAt = freshnessExpiresAt;
    }
  };

  // station-info(route_graph_topology)는 수집 시각 기준 창(#904: 컷오버 전 P1D, 후 P7D) 끝에서 만료다.
  // 후보 시계는 그대로 두고 station-info 수집 시각만 7일 전으로 옮겨 다른 fan-in 입력이 먼저 만료되지 않게 한다.
  const topology = await committedSelectionInputs();
  const expiredTopologyCapturedAt = new Date(Date.parse(topology.fanIn.evaluatedAt) - 7 * 24 * 60 * 60 * 1_000).toISOString();
  topology.sourceInventory.sources.find(({ id }) => id === "incheon-transit-station-info").topologyAdmissionEvidence.capturedAt
    = expiredTopologyCapturedAt;
  syncIncheonLedgerCapturedAt(topology, "incheon-transit-station-info", "route_graph_topology", expiredTopologyCapturedAt);
  await assert.rejects(resolveNationwideCandidateInputSnapshots(topology),
    /nationwide candidate input is expired for incheon-transit-station-info/);

  // 시간표(incheon_timetable_observation, capturedAt·P30D)는 수집 30일 뒤 만료다.
  // 후보 시계는 그대로 두고 line1 수집 시각만 30일 전으로 옮긴다. 시계를 옮기면 다른 입력이 먼저 만료될 수 있다.
  const timetable = await committedSelectionInputs();
  const expiredLine1CapturedAt = new Date(Date.parse(timetable.fanIn.evaluatedAt) - 30 * 24 * 60 * 60 * 1_000).toISOString();
  timetable.sourceInventory.sources.find(({ id }) => id === "incheon-line1-train-timetable").scheduleAdmissionEvidence.capturedAt
    = expiredLine1CapturedAt;
  syncIncheonLedgerCapturedAt(timetable, "incheon-line1-train-timetable", "incheon_timetable_observation", expiredLine1CapturedAt);
  await assert.rejects(resolveNationwideCandidateInputSnapshots(timetable), /nationwide candidate input is expired for incheon-line1-train-timetable/);

  // 후보 시계보다 늦은 수집은 미래 관측으로 실패한다.
  const future = await committedSelectionInputsWithinIncheonWindow();
  const line1CapturedAt = future.sourceInventory.sources.find(({ id }) => id === "incheon-line1-train-timetable").scheduleAdmissionEvidence.capturedAt;
  future.fanIn.evaluatedAt = new Date(Date.parse(line1CapturedAt) - 1).toISOString();
  const adjustedTopologyCapturedAt = new Date(Date.parse(future.fanIn.evaluatedAt) - 60_000).toISOString();
  future.sourceInventory.sources.find(({ id }) => id === "incheon-transit-station-info").topologyAdmissionEvidence.capturedAt
    = adjustedTopologyCapturedAt;
  syncIncheonLedgerCapturedAt(future, "incheon-transit-station-info", "route_graph_topology", adjustedTopologyCapturedAt);
  await assert.rejects(resolveNationwideCandidateInputSnapshots(future), /nationwide candidate input is observed after the candidate clock for incheon-line1-train-timetable/);
});

test("인천 3개 원천 입력은 원장 LOCKED terminal head·약관 해시·내용 해시와 결속되고 어긋나면 실패한다", async () => {
  const worktreeSelectionInputs = async () => {
    const readWorktree = (relative) => readFile(path.join(root, relative));
    const [committed, worktreeInventoryBytes, worktreeSnapshotsBytes, worktreeGovernanceBytes, freshnessBytes] = await Promise.all([
      committedSelectionInputs(),
      readWorktree("tools/datapack/source-inventory.json"),
      readWorktree("tools/datapack/release/source-snapshots.json"),
      readWorktree("tools/datapack/source-governance-policy.json"),
      readWorktree("release/product-gates/datapack-freshness-sla.json"),
    ]);
    const worktreeInventory = JSON.parse(worktreeInventoryBytes);
    const worktreeSnapshots = JSON.parse(worktreeSnapshotsBytes);
    const freshnessPolicy = JSON.parse(freshnessBytes);
    const incheonSourceIds = new Set([
      "incheon-transit-station-info",
      "incheon-line1-train-timetable",
      "incheon-line2-train-timetable",
      "incheon-transit-accessibility",
    ]);
    const worktreeSourcesById = new Map(
      worktreeInventory.sources.filter(({ id }) => incheonSourceIds.has(id)).map((entry) => [entry.id, entry]),
    );
    const sourceInventory = {
      ...committed.sourceInventory,
      sources: committed.sourceInventory.sources.map((entry) => worktreeSourcesById.get(entry.id) ?? entry),
    };
    const incheonRows = [...worktreeSnapshots.filter(({ sourceId }) => incheonSourceIds.has(sourceId))];
    const incheonSpecs = [
      ["incheon-transit-station-info", "topologyAdmissionEvidence"],
      ["incheon-line1-train-timetable", "scheduleAdmissionEvidence"],
      ["incheon-line2-train-timetable", "scheduleAdmissionEvidence"],
    ];
    const maxCapturedMillis = Math.max(
      ...incheonSpecs.map(([id, field]) => Date.parse(worktreeSourcesById.get(id)?.[field]?.capturedAt ?? 0)),
    );
    const evalNow = new Date(Math.max(Date.parse(committed.fanIn.evaluatedAt), maxCapturedMillis + 60_000));
    const heads = validateLineage(incheonRows).headsBySource;
    if (incheonSpecs.some(([id, field]) => heads[id] !== worktreeSourcesById.get(id)?.[field]?.snapshotId)) {
      const prepared = await prepareIncheonDatapackSourceRegistration({
        repositoryRoot: root,
        inventoryBytes: worktreeInventoryBytes,
        governanceBytes: worktreeGovernanceBytes,
        freshnessBytes,
        ledgerBytes: worktreeSnapshotsBytes,
        now: evalNow,
      });
      const rowBySnapshotId = new Map(incheonRows.map((row) => [row.snapshotId, row]));
      for (const item of prepared.items) {
        if (heads[item.spec.sourceId] === item.snapshotId) continue;
        const capturedDate = item.snapshot.capturedAt.slice(0, 10).replaceAll("-", "");
        const objectKey = `source-raw/${item.spec.sourceId}/${capturedDate}/${item.rawObjectSha256}.json`;
        const target = {
          ociNamespace: "axvym6vk8g7i",
          bucket: "easysubway-datapacks",
          objectKey,
          rawObjectUri: `oci://axvym6vk8g7i/easysubway-datapacks/${objectKey}`,
        };
        const receipt = {
          schemaVersion: 1,
          artifactKind: "static-network-source-raw-object-receipt",
          sourceId: item.spec.sourceId,
          snapshotId: item.snapshotId,
          capturedAt: item.snapshot.capturedAt,
          rawObjectUri: target.rawObjectUri,
          rawObjectSha256: item.rawObjectSha256,
          byteSize: item.snapshotBytes.length,
          storedAt: evalNow.toISOString(),
          rawRetentionExpiresAt: item.rawRetentionExpiresAt,
          ociNamespace: target.ociNamespace,
          bucket: target.bucket,
          objectKey,
          contentType: "application/json",
        };
        const previousRow = heads[item.spec.sourceId] ? rowBySnapshotId.get(heads[item.spec.sourceId]) ?? null : null;
        incheonRows.push(buildIncheonSnapshotLedgerRow({
          item,
          receipt,
          target,
          governancePolicyVersion: prepared.governance.policyVersion,
          governancePolicySha256: prepared.governanceSha256,
          previousRow,
          now: evalNow,
        }));
      }
    }
    const fanIn = structuredClone(committed.fanIn);
    if (Date.parse(fanIn.evaluatedAt) < evalNow.valueOf()) {
      fanIn.evaluatedAt = evalNow.toISOString();
      for (const selectedRow of fanIn.selectedSources) {
        if (Date.parse(selectedRow.freshnessExpiresAt) <= evalNow.valueOf()) {
          selectedRow.freshnessExpiresAt = new Date(evalNow.valueOf() + 86_400_000).toISOString();
        }
      }
    }
    const sourceSnapshots = [
      ...committed.sourceSnapshots.filter(({ sourceId }) => !incheonSourceIds.has(sourceId)),
      ...incheonRows,
    ];
    return {
      sourceInventory,
      sourceSnapshots,
      fanIn,
      freshnessPolicy,
      readSourceBytes: (relative) => (
        relative.startsWith("tools/datapack/sources/incheon-") ? readWorktree(relative) : pinnedRead(relative)
      ),
    };
  };

  const base = await worktreeSelectionInputs();
  const selected = await resolveNationwideCandidateInputSnapshots(base);
  for (const [key, sourceId] of [
    ["incheonTopology", "incheon-transit-station-info"],
    ["incheonLine1", "incheon-line1-train-timetable"],
    ["incheonLine2", "incheon-line2-train-timetable"],
  ]) {
    const headId = validateLineage(base.sourceSnapshots).headsBySource[sourceId];
    assert.ok(headId, `${sourceId} ledger head must exist`);
    assert.equal(selected[key].snapshotId, headId, `${key} must match ledger head`);

    // 1. 원장 행 누락 시 거부
    const missingRow = await worktreeSelectionInputs();
    missingRow.sourceSnapshots = missingRow.sourceSnapshots.filter((row) => row.sourceId !== sourceId);
    await assert.rejects(
      resolveNationwideCandidateInputSnapshots(missingRow),
      new RegExp(`terminal snapshot head missing for ${sourceId}`),
    );

    // 2. 원장 head 분기(ambiguous) 시 거부
    const forkedRow = await worktreeSelectionInputs();
    const currentHead = forkedRow.sourceSnapshots.find((row) => row.snapshotId === headId);
    forkedRow.sourceSnapshots.push({ ...currentHead, snapshotId: `${headId}-fork`, previousSnapshotId: null });
    await assert.rejects(
      resolveNationwideCandidateInputSnapshots(forkedRow),
      new RegExp(`terminal snapshot head mismatch for ${sourceId}`),
    );

    // 3. 원장 행 상태가 LOCKED가 아니면 거부
    const unlockedRow = await worktreeSelectionInputs();
    unlockedRow.sourceSnapshots.find((row) => row.snapshotId === headId).snapshotStatus = "QUARANTINED";
    await assert.rejects(
      resolveNationwideCandidateInputSnapshots(unlockedRow),
      new RegExp(`nationwide candidate input admission evidence does not match ledger head for ${sourceId}`),
    );

    // 4. 원장 contentSha256 불일치 시 거부
    const mismatchedContent = await worktreeSelectionInputs();
    mismatchedContent.sourceSnapshots.find((row) => row.snapshotId === headId).contentSha256 = "0".repeat(64);
    await assert.rejects(
      resolveNationwideCandidateInputSnapshots(mismatchedContent),
      new RegExp(`nationwide candidate input admission evidence does not match ledger head for ${sourceId}`),
    );

    // 5. inventory licenseEvidenceHash 불일치 시 거부
    const tamperedLicense = await worktreeSelectionInputs();
    tamperedLicense.sourceInventory.sources.find(({ id }) => id === sourceId).admissionEvidence = {
      licenseEvidenceHash: "f".repeat(64),
    };
    await assert.rejects(
      resolveNationwideCandidateInputSnapshots(tamperedLicense),
      new RegExp(`nationwide candidate input license evidence does not match inventory license for ${sourceId}`),
    );
  }
});

// #862: MOLIT 환승 이동 원천은 정책으로 유도한 freshUntil이 후보 시계 이전이면 만료로 실패한다.
test("MOLIT 환승 이동 원천은 정책 신선도가 후보 시계 이전이면 만료로 실패한다(#862)", async () => {
  const readJson = async (relative) => JSON.parse((await pinnedRead(relative)).toString("utf8"));
  const sourceInventory = await readJson("tools/datapack/source-inventory.json");
  const sourceSnapshots = await readJson("tools/datapack/release/source-snapshots.json");
  const freshnessPolicy = await readJson("release/product-gates/datapack-freshness-sla.json");
  const admission = sourceInventory.sources.find(({ id }) => id === "molit-railway-transfer-movement").rawSnapshotAdmission;
  const metadata = await readJson(admission.metadataPath);
  const read = (relative) => pinnedRead(relative);
  const before = new Date(Date.parse(metadata.freshUntil) - 60_000).toISOString();
  const resolved = await resolveMolitTransferSnapshot({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: before, read });
  assert.equal(resolved.metadata.snapshotId, admission.snapshotId);
  assert.equal(resolved.row.snapshotId, admission.snapshotId);
  await assert.rejects(resolveMolitTransferSnapshot({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: metadata.freshUntil, read }),
    /nationwide candidate MOLIT transfer snapshot is expired/);
  const future = new Date(Date.parse(metadata.observedAt) - 60_000).toISOString();
  await assert.rejects(resolveMolitTransferSnapshot({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: future, read }),
    /nationwide candidate MOLIT transfer snapshot is observed after the candidate clock/);
});

test("#945 MOLIT 환승 이동경로 원천은 원장 LOCKED 행과 결속되고 candidate-build-spec.json sourceSnapshotIds에 포함된다", async () => {
  const readJson = async (relative) => JSON.parse((await pinnedRead(relative)).toString("utf8"));
  const [sourceInventory, sourceSnapshots, freshnessPolicy, buildSpec] = await Promise.all([
    readJson("tools/datapack/source-inventory.json"),
    readJson("tools/datapack/release/source-snapshots.json"),
    readJson("release/product-gates/datapack-freshness-sla.json"),
    readJson("tools/datapack/release/candidate-build-spec.json"),
  ]);
  assert.ok(buildSpec.sourceSnapshotIds.includes("molit-railway-transfer-movement-20260811"));
  const specProjection = buildSpec.sourceSnapshots.find(({ sourceId }) => sourceId === "molit-railway-transfer-movement");
  assert.equal(specProjection?.snapshotId, "molit-railway-transfer-movement-20260811");
  assert.equal(specProjection?.admissionRecordSha256s?.[0]?.kind, "rawSnapshotAdmission");

  const withoutRow = sourceSnapshots.filter(({ sourceId }) => sourceId !== "molit-railway-transfer-movement");
  await assert.rejects(
    resolveMolitTransferSnapshot({ sourceInventory, sourceSnapshots: withoutRow, freshnessPolicy, evaluatedAt: buildSpec.publishedAt, read: pinnedRead }),
    /nationwide candidate MOLIT transfer snapshot is missing from the ledger/,
  );

  const mismatchedRow = structuredClone(sourceSnapshots);
  mismatchedRow.find(({ sourceId }) => sourceId === "molit-railway-transfer-movement").rawSha256 = "0".repeat(64);
  await assert.rejects(
    resolveMolitTransferSnapshot({ sourceInventory, sourceSnapshots: mismatchedRow, freshnessPolicy, evaluatedAt: buildSpec.publishedAt, read: pinnedRead }),
    /nationwide candidate MOLIT transfer snapshot does not match the ledger head/,
  );
});


test("#899 수도권 공식 시간표 입력은 admission evidence가 없거나 후보 시계 뒤에 관측됐거나 만료되면 실패한다", async () => {
  const missing = await committedSelectionInputs();
  delete missing.sourceInventory.sources.find(({ id }) => id === "kric-nationwide-timetable-file").capitalScheduleAdmissionEvidence;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(missing),
    /snapshot path missing or ambiguous for kric-nationwide-timetable-file capitalScheduleAdmissionEvidence/);

  const future = await committedSelectionInputs();
  const evidence = future.sourceInventory.sources.find(({ id }) => id === "kric-nationwide-timetable-file").capitalScheduleAdmissionEvidence;
  evidence.observedAt = new Date(Date.parse(future.fanIn.evaluatedAt) + 60_000).toISOString();
  await assert.rejects(resolveNationwideCandidateInputSnapshots(future),
    /observed after the candidate clock for kric-nationwide-timetable-file/);

  // official_static_timetable_confirmation(P7D): 관측 7일 뒤 후보 시계에서는 만료다.
  const expired = await committedSelectionInputs();
  const expiredEvidence = expired.sourceInventory.sources.find(({ id }) => id === "kric-nationwide-timetable-file").capitalScheduleAdmissionEvidence;
  expiredEvidence.observedAt = new Date(Date.parse(expired.fanIn.evaluatedAt) - 7 * 86_400_000).toISOString();
  await assert.rejects(resolveNationwideCandidateInputSnapshots(expired), /nationwide candidate input is expired for kric-nationwide-timetable-file/);

  const tampered = await committedSelectionInputs();
  const readCommitted = tampered.readSourceBytes;
  tampered.readSourceBytes = async (relative) => {
    const bytes = await readCommitted(relative);
    if (relative !== `tools/datapack/sources/${COMMITTED_INPUT_SNAPSHOT_IDS.capitalTimetable}.json`) return bytes;
    return Buffer.from(JSON.stringify({ ...JSON.parse(bytes), rawSha256: "0".repeat(64) }));
  };
  await assert.rejects(resolveNationwideCandidateInputSnapshots(tampered), /raw binding mismatch for kric-nationwide-timetable-file/);
});

test("인천 입력은 inventory admission evidence가 없거나 원본 바이트가 다르면 실패한다", async () => {
  const missing = await committedSelectionInputsWithinIncheonWindow();
  delete missing.sourceInventory.sources.find(({ id }) => id === "incheon-line1-train-timetable").scheduleAdmissionEvidence;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(missing), /snapshot path missing or ambiguous for incheon-line1-train-timetable/);

  const tampered = await committedSelectionInputsWithinIncheonWindow();
  const readCommitted = tampered.readSourceBytes;
  tampered.readSourceBytes = async (relative) => {
    const bytes = await readCommitted(relative);
    if (relative !== `tools/datapack/sources/${COMMITTED_INPUT_SNAPSHOT_IDS.incheonLine2}.json`) return bytes;
    return Buffer.from(JSON.stringify({ ...JSON.parse(bytes), rawSha256: "0".repeat(64) }));
  };
  await assert.rejects(resolveNationwideCandidateInputSnapshots(tampered), /raw binding mismatch for incheon-line2-train-timetable/);
});

test("광주·대전 보관본 projection이 없거나 현재 보관본 head·계약과 다르면 후보 입력 선택이 실패한다(#913)", async () => {
  const kric = (inputs) => inputs.sourceInventory.sources.find(({ id }) => id === "kric-nationwide-timetable-file");
  const missing = await committedSelectionInputsWithinIncheonWindow();
  delete kric(missing).retainedGwangjuProjectionEvidence;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(missing), /snapshot path missing or ambiguous for kric-nationwide-timetable-file retainedGwangjuProjectionEvidence/);

  const missingDaejeon = await committedSelectionInputsWithinIncheonWindow();
  delete kric(missingDaejeon).retainedDaejeonProjectionEvidence;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(missingDaejeon), /snapshot path missing or ambiguous for kric-nationwide-timetable-file retainedDaejeonProjectionEvidence/);

  const stale = await committedSelectionInputsWithinIncheonWindow();
  kric(stale).retainedGwangjuProjectionEvidence.retainedSnapshotId = "kric-nationwide-timetable-file-older";
  await assert.rejects(resolveNationwideCandidateInputSnapshots(stale), /RETAINED_GWANGJU_PROJECTION_EVIDENCE/);

  const staleDaejeon = await committedSelectionInputsWithinIncheonWindow();
  kric(staleDaejeon).retainedDaejeonProjectionEvidence.retainedSnapshotId = "kric-nationwide-timetable-file-older";
  await assert.rejects(resolveNationwideCandidateInputSnapshots(staleDaejeon), /RETAINED_DAEJEON_PROJECTION_EVIDENCE/);

  const contract = await committedSelectionInputsWithinIncheonWindow();
  const head = contract.sourceSnapshots.find(({ snapshotId }) => snapshotId === kric(contract).retainedScheduleAdmissionEvidence.snapshotId);
  head.retainedTimetableInputs = structuredClone(head.retainedTimetableInputs);
  head.retainedTimetableInputs.contract.serviceDayStartSeconds += 1;
  await assert.rejects(resolveNationwideCandidateInputSnapshots(contract), /retained Gwangju contract does not match the admitted head/);

  // 리뷰 F3: snapshot과 inventory evidence를 함께 바꿔 내부 해시를 맞춰도 원장 head 관측 sha와 다르면 실패한다.
  const forged = await committedSelectionInputsWithinIncheonWindow();
  const forgedEvidence = kric(forged).retainedGwangjuProjectionEvidence;
  const original = JSON.parse(await forged.readSourceBytes(forgedEvidence.snapshotPath));
  const { snapshotId: _id, contentSha256: _content, ...body } = original;
  body.observationRawObjectSha256 = "f".repeat(64);
  const contentSha256 = createHash("sha256").update(canonicalJson(body)).digest("hex");
  const forgedSnapshot = { snapshotId: `kric-nationwide-timetable-file-gwangju-${contentSha256}`, contentSha256, ...body };
  Object.assign(forgedEvidence, { snapshotId: forgedSnapshot.snapshotId, snapshotPath: `tools/datapack/sources/${forgedSnapshot.snapshotId}.json`,
    contentSha256, observationRawObjectSha256: body.observationRawObjectSha256 });
  const readCommitted = forged.readSourceBytes;
  forged.readSourceBytes = async (relative) => (relative === forgedEvidence.snapshotPath ? Buffer.from(JSON.stringify(forgedSnapshot)) : readCommitted(relative));
  await assert.rejects(resolveNationwideCandidateInputSnapshots(forged), /RETAINED_GWANGJU_PROJECTION_LEDGER/);
});

test("prepare-nationwide-candidate-run은 원장 head로 고르는 입력 경로를 하드코딩하지 않는다", async () => {
  const source = await readFile(path.join(root, "tools/datapack/prepare-nationwide-candidate-run.mjs"), "utf8");
  for (const snapshotId of Object.values(COMMITTED_INPUT_SNAPSHOT_IDS)) {
    assert.equal(source.includes(snapshotId), false, `${snapshotId} must come from the ledger head`);
  }
});

// #862 2단계 추가 사항: 신선도·식별자 상수를 원장 head(fan-in)·inventory head·정책에서 유도한다.
const HARDCODED_CANDIDATE_CONSTANTS = Object.freeze([
  "nationwide-candidate-20260923",
  "2026-12-08T03:16:08.098Z",
  "2027-08-11T00:00:00.000Z",
  "2027-08-15T09:40:38.817Z",
  "2026-08-15T09:40:38.817Z",
  "2026-07-29T12:32:28.000Z",
  "2026-09-05T17:29:18.428Z",
  "2026-09-04T17:29:18.428Z",
  "seoul-metro-transfer-distance-duration-20260815T094038817Z",
  "molit-railway-transfer-movement-20250811",
  "capital-route-topology-20260904",
  "capital-route-topology-20260724",
  "capital-topology-reverification-20260904",
  "seoul-metro-official-od-fares-current-20260826T035408251Z",
  "itx-cheongchun-topology-evidence-20260830151508786",
  "3a45dc1d82f81666c48eeef81fdc35b0e4a0c59312e4b26907f644c45b518ce3",
  "39978b3c3dd3fb64b7f15d739453b19ad0b51a0f216cea22d3efb77dbfebf398",
  "c64b8a890c1576368566e89b5a70fdbaa88292f1b87fd44462d9a0a2bd33b4b0",
  "82dc0d5a7c726532e8aca86b31603c0edd3cd238a67b4067f4aab0ac59e27edf",
  "56aea1437ed41bfa113dae3553aa6823b9eb1a0c18418fa2e4f4347ca4155595",
  "057e89316465215d7bc0add5d28d4bddc7f10d3756970ff4d2def02c51838a1f",
  "0532458dc81590ad020987ddb34ef301ab96a86d1475325f94c8c956066f8b84",
  "1026e93ae3c6fd81bf9a6ac92b810439fc7e7e9fdd0a7c8167840cb5876d84a4",
  "6734a85960a9c14c177f1df6754f764fadfd44a9e2c2627ce77d771b75208d18",
  "02a70526eb373f2e9925075e588f8b520fc1eeeb292eb53d43655439a897d608",
  "a5d64bbabd8d4ef5f88a3f06c6eb1a3ebc2c682e62e42b899d8b8e689bb26d8c",
  "50e2f03b2975c26d488b4f0a23c9a0f5cad7e91a56eb9b7b4977fbbba611745d",
  "9b15822f3e82d8c360be1c9006ae691ec87c7117e3f8ec47d25eec93132fcb4a",
]);

test("#862 prepare는 신선도·식별자 상수와 날짜 fallback을 하드코딩하지 않는다", async () => {
  const source = await readFile(path.join(root, "tools/datapack/prepare-nationwide-candidate-run.mjs"), "utf8");
  for (const literal of HARDCODED_CANDIDATE_CONSTANTS) {
    assert.equal(source.includes(literal), false, `${literal} must be derived from the ledger, inventory or policy head`);
  }
  assert.doesNotMatch(source, /\?\?\s*"20[0-9]{2}-[0-9]{2}-[0-9]{2}/u, "date fallbacks must not hide a missing source date");
});

test("#862 prepare 증거 행·네트워크 증거·운임 증거는 fan-in head·inventory head·정책에서 유도된다", async () => {
  const readJson = async (relative) => JSON.parse((await pinnedRead(relative)).toString("utf8"));
  const fanIn = await readJson("tools/datapack/release/current-five-region-source-fan-in.json");
  const inventory = await readJson("tools/datapack/source-inventory.json");
  const policy = await readJson("release/product-gates/datapack-freshness-sla.json");
  const head = (sourceId) => fanIn.selectedSources.find((row) => row.sourceId === sourceId);
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead", approvedBy: "data-release-authority", releaseSequence: 122, writeFiles: false,
  });

  const date = fanIn.evaluatedAt.slice(0, 10).replaceAll("-", "");
  assert.equal(result.candidateId, `nationwide-candidate-${date}-seq122`);

  const rows = result.stationLineInput.evidenceRows;
  for (const sourceId of [
    "busan-transportation-accessibility", "daegu-transportation-accessibility",
    "daejeon-transportation-accessibility", "gwangju-transportation-accessibility",
    "kric-station-convenience-standard", "seoul-metro-transfer-distance-duration",
  ]) {
    const selected = rows.filter((row) => row.sourceId === sourceId);
    assert.ok(selected.length > 0, sourceId);
    for (const row of selected) {
      assert.equal(row.sourceSnapshotId, head(sourceId).snapshotId, sourceId);
      assert.equal(row.freshUntil, head(sourceId).freshnessExpiresAt, sourceId);
      assert.equal(row.licenseId, head(sourceId).licenseRecordSha256, sourceId);
    }
  }

  const molitSource = inventory.sources.find(({ id }) => id === "molit-railway-transfer-movement");
  const molitMeta = await readJson(molitSource.rawSnapshotAdmission.metadataPath);
  const molitClass = policy.sourceClasses.find(({ sourceIds }) => sourceIds?.includes("molit-railway-transfer-movement"));
  const { deriveFreshnessExpiresAt } = await import("./freshness-policy.mjs");
  const molitFreshUntil = deriveFreshnessExpiresAt({
    policy, sourceClassId: molitClass.id, basisAt: molitMeta[molitClass.basisField], evaluationAt: molitMeta.capturedAt,
  });
  const molitRows = rows.filter((row) => row.sourceId === "molit-railway-transfer-movement");
  assert.ok(molitRows.length > 0);
  for (const row of molitRows) {
    assert.equal(row.sourceSnapshotId, molitSource.rawSnapshotAdmission.snapshotId);
    assert.equal(row.freshUntil, molitFreshUntil);
    assert.equal(row.evidenceRawSha256, molitSource.rawSnapshotAdmission.rawSha256);
  }

  const edges = result.preparation.materialization.networkEdgeEvidence;
  const capitalHead = head("capital-route-topology");
  const candidateSnapshot = await readJson(`tools/datapack/sources/${capitalHead.snapshotId}.json`);
  assert.equal(edges.capitalTopologyCandidate.snapshotId, capitalHead.snapshotId);
  assert.equal(edges.capitalTopologyAdmission.snapshotId, capitalHead.snapshotId);
  assert.equal(edges.capitalTopologyAdmission.contentSha256, capitalHead.contentSha256);
  assert.equal(edges.capitalTopologyAdmission.freshUntil, candidateSnapshot.freshUntil);
  const reverification = await readJson(edges.capitalTopologyReverification.path);
  assert.equal(reverification.candidate.contentSha256, capitalHead.contentSha256);
  assert.equal(edges.capitalTopology.snapshotId, reverification.baseline.snapshotId);
  for (const key of ["capitalTopology", "capitalTopologyCandidate", "capitalTopologyReverification", "itxCoverageContract"]) {
    assert.equal(edges[key].sha256, sha256(await pinnedRead(edges[key].path)), key);
  }

  const contract = await readJson("tools/datapack/itx-cheongchun-coverage-contract.json");
  const artifactStamp = contract.sourceTimetableArtifact.artifactId.replace("itx-cheongchun-source-timetable-", "");
  assert.equal(result.preparation.materialization.itxTopologyEvidencePath, `tools/datapack/itx-cheongchun-topology-evidence-${artifactStamp}.json`);
  assert.equal(result.preparation.materialization.itxTopologyEvidenceSha256,
    sha256(await pinnedRead(result.preparation.materialization.itxTopologyEvidencePath)));

  const admissionBytes = await pinnedRead("tools/datapack/official-od-fare-admission.json");
  const fareAdmission = JSON.parse(admissionBytes).admissions.find(({ sourceId }) => sourceId === "seoul-metro-official-od-fares");
  const fare = result.preparation.materialization.officialOdFareEvidence;
  assert.deepEqual(Object.keys(fare).sort(), ["admissionHash", "evidenceHash", "mappingLedgerHash", "quoteSetHash", "quotes", "snapshotId", "sourceId"]);
  assert.equal(fare.snapshotId, fareAdmission.snapshotId);
  assert.equal(fare.evidenceHash, fareAdmission.evidenceHash);
  assert.equal(fare.admissionHash, sha256(admissionBytes));
  assert.equal(fare.quoteSetHash, fareAdmission.quoteSetHash);
  assert.equal(fare.mappingLedgerHash, fareAdmission.fareStationLineMappingLedgerHash);
  assert.deepEqual(fare.quotes, result.finalPack.officialOdFareQuotes.filter(({ sourceId }) => sourceId === fare.sourceId));
});

test("nationwide candidate preparation은 tracked ITX coverage contract와 승인 원천의 버전 topology 증거에 결속된다", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });
  const contractPath = "tools/datapack/itx-cheongchun-coverage-contract.json";
  const contractBytes = await pinnedRead(contractPath);
  const artifactId = JSON.parse(contractBytes).sourceTimetableArtifact.artifactId;
  const digits = /^itx-cheongchun-source-timetable-([0-9]{17})$/u.exec(artifactId)?.[1];
  assert.ok(digits, "tracked ITX source artifact id must be versioned");
  const evidencePath = `tools/datapack/itx-cheongchun-topology-evidence-${digits}.json`;
  const evidenceBytes = await pinnedRead(evidencePath);
  const { materialization } = result.preparation;
  assert.deepEqual(materialization.networkEdgeEvidence.itxCoverageContract, {
    path: contractPath,
    sha256: sha256(contractBytes),
  });
  assert.equal(materialization.itxTopologyEvidencePath, evidencePath);
  assert.equal(materialization.itxTopologyEvidenceSha256, sha256(evidenceBytes));
});

// #862: build spec은 prepare가 아니라 build-nationwide-candidate --preparation이 만든다(결정 C).
// 커밋된 spec이 커밋된 preparation과 같은 ITX 결속을 쓰는지 본다.
test("nationwide candidate build spec은 preparation과 같은 ITX coverage contract·topology 증거 결속을 쓴다", async () => {
  const readJson = async (relative) => JSON.parse((await pinnedRead(relative)).toString("utf8"));
  const { materialization } = await readJson("tools/datapack/release/nationwide-candidate-preparation.json");
  const buildSpec = await readJson("tools/datapack/release/candidate-build-spec.json");
  assert.deepEqual(
    buildSpec.networkEdgeEvidence.itxCoverageContract,
    materialization.networkEdgeEvidence.itxCoverageContract,
  );
  assert.equal(buildSpec.itxTopologyEvidencePath, materialization.itxTopologyEvidencePath);
  assert.equal(buildSpec.itxTopologyEvidenceSha256, materialization.itxTopologyEvidenceSha256);
});

// #867 리뷰 F1: 광주 FACILITY 판정은 합성 행으로 네 경우를 각각 고정한다. 공식 행이 없는 유형(null)은
// 미관측이므로, 관측 시설이 없고 null이 남아 있으면 부재로 단정하지 않는다.
test("광주 FACILITY 판정은 null을 미관측으로, 0만 있을 때만 부재로, 양수가 있으면 존재로 본다(#867 F1)", () => {
  const row = (elevator, wheelchairLift, escalator) => ({ elevator, wheelchair_lift: wheelchairLift, escalator });
  assert.equal(gwangjuFacilityState(row(null, null, null)), "UNKNOWN", "전부 null");
  assert.equal(gwangjuFacilityState(row(null, 0, null)), "UNKNOWN", "null·0 혼합(녹동 형태)");
  assert.equal(gwangjuFacilityState(row(0, null, 0)), "UNKNOWN", "null·0 혼합");
  assert.equal(gwangjuFacilityState(row(0, 0, 0)), "VERIFIED_ABSENT", "전부 0");
  assert.equal(gwangjuFacilityState(row(2, null, 0)), "VERIFIED_PRESENT", "양수와 null·0 혼합");
  assert.equal(gwangjuFacilityState(row(0, 0, 1)), "VERIFIED_PRESENT", "양수와 0");
});

// #872 S1: 환승 경로(station_pathway_edges)와 역내 환승 route edge는 공식 원천의 거리·시간에만 근거한다.
// 공식 지표가 없는 쌍은 경로 행을 만들지 않고, 추정 공식·다른 방향 대체·무단차 단정을 쓰지 않는다.
const TRANSFER_METRICS_PATH = "tools/datapack/release/current-transfer-topology-metrics.json";
const SEOUL_TRANSFER_SOURCE_ID = "seoul-metro-transfer-distance-duration";
const MOLIT_TRANSFER_SOURCE_ID = "molit-railway-transfer-movement";
const BUSAN_TRANSFER_METRICS_PATH = "tools/datapack/release/current-busan-transfer-metrics.json";
const BUSAN_TRANSFER_SOURCE_ID = "busan-transportation-route-topology";
const MEASURED_METRICS_PATH = "tools/datapack/release/current-seoul-measured-transfer-metrics.json";
const MEASURED_SOURCE_ID = "seoul-metro-transfer-car-door-duration";
const DISTANCE_DERIVATION = "STANDARD_PACE_FROM_MEASURED_TIME";
// 이슈 #872 재현 근거의 부산·대구 MOLIT 환승역: 동래(역 밖 횡단 경로를 무단차로 단정), 거제·벡스코(다른 방향 경로 대체).
const MOLIT_ESTIMATE_STATION_IDS = ["station-dbfe9e072d98", "station-623ba7995f56", "station-fbcc387e1db9"];

async function preparedTransferEvidence() {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });
  // #872 S3: 공식 환승 지표는 서울교통공사 지표와 부산교통공사 지표 두 원천이다. 방향마다 원천 id와 시간을 함께 들고 다닌다.
  const seoulMetrics = JSON.parse((await pinnedRead(TRANSFER_METRICS_PATH)).toString("utf8")).metrics
    .map((metric) => ({ ...metric, sourceId: SEOUL_TRANSFER_SOURCE_ID }));
  const busanMetrics = JSON.parse((await pinnedRead(BUSAN_TRANSFER_METRICS_PATH)).toString("utf8")).metrics
    .map((metric) => ({ ...metric, sourceId: BUSAN_TRANSFER_SOURCE_ID, officialDurationSecondsReference: metric.officialDurationSeconds }));
  // #876(메인 결정 B): 실측 환승시간과 겹치는 서울 방향은 시간 = 실측, 거리 = 서울교통공사 공식 거리, 원천 = 실측 원천,
  // 레코드 hash = 두 원천 레코드 hash의 결속이다. 실측 원천만 있는 방향(거리 없음)은 후보에서 사용 불가다.
  const measuredByDirection = new Map(JSON.parse((await pinnedRead(MEASURED_METRICS_PATH)).toString("utf8")).metrics
    .map((metric) => [`${metric.stationId}\0${metric.fromLineId}\0${metric.toLineId}`, metric]));
  const precedence = (metric) => {
    const timed = measuredByDirection.get(`${metric.stationId}\0${metric.fromLineId}\0${metric.toLineId}`);
    if (!timed) return metric;
    return {
      ...metric, sourceId: MEASURED_SOURCE_ID, officialDurationSecondsReference: timed.measuredDurationSeconds,
      sourceRecordSha256: sha256(JSON.stringify({ distanceSourceRecordSha256: metric.sourceRecordSha256, durationSourceRecordSha256: timed.sourceRecordSha256 })),
    };
  };
  // #878(QA 결정 2026-10-02): 거리 원천이 없는 실측 방향은 거리 = round(실측초 × 1.2)로 유도한 공식 시간 환승이다.
  // 유도 표기와 실측 레코드 hash를 함께 결속한다. 실측 0초 방향은 거리·시간이 모두 0이라 서버 근거 판별을 통과하지 못해 사용 불가다.
  const seoulDirections = new Set(seoulMetrics.map((metric) => `${metric.stationId}\0${metric.fromLineId}\0${metric.toLineId}`));
  const derivedMetrics = [...measuredByDirection.entries()]
    .filter(([key, timed]) => !seoulDirections.has(key) && timed.measuredDurationSeconds > 0)
    .map(([, timed]) => ({
      stationId: timed.stationId, fromLineId: timed.fromLineId, toLineId: timed.toLineId, sourceId: MEASURED_SOURCE_ID,
      distanceMeters: Math.round(timed.measuredDurationSeconds * 1.2), officialDurationSecondsReference: timed.measuredDurationSeconds,
      metricProvenance: "OFFICIAL_SOURCE", distanceDerivation: DISTANCE_DERIVATION,
      sourceRecordSha256: sha256(JSON.stringify({ derivationPaceMetersPerSecond: 1.2, distanceDerivation: DISTANCE_DERIVATION, durationSourceRecordSha256: timed.sourceRecordSha256 })),
    }));
  const metrics = [...seoulMetrics.map(precedence), ...busanMetrics, ...derivedMetrics];
  const metricByDirection = new Map(metrics.map((metric) => [
    `${metric.stationId}\0${metric.fromLineId}\0${metric.toLineId}`, metric,
  ]));
  const nodeById = new Map(result.finalPack.stationPathwayNodes.map((node) => [node.id, node]));
  const edgeDirection = (edge) => {
    const from = nodeById.get(edge.fromNodeId);
    const to = nodeById.get(edge.toNodeId);
    assert.ok(from && to, `pathway edge ${edge.id} endpoints must be pathway nodes`);
    assert.equal(from.stationId, to.stationId, `pathway edge ${edge.id} must stay in one station`);
    return `${from.stationId}\0${from.lineId}\0${to.lineId}`;
  };
  return { result, metrics, metricByDirection, edgeDirection, measuredByDirection };
}

test("#872 S1 공식 지표가 없는 환승 쌍은 경로 행을 만들지 않고 규칙 FK는 null·UNVERIFIED다", async () => {
  const { result, metricByDirection, edgeDirection } = await preparedTransferEvidence();
  const pack = result.finalPack;

  for (const edge of pack.stationPathwayEdges) {
    assert.ok(metricByDirection.has(edgeDirection(edge)), `pathway edge ${edge.id} has no official metric for its direction`);
    assert.notEqual(edge.verificationStatus, "UNVERIFIED", `UNVERIFIED pathway edge must not be emitted: ${edge.id}`);
    assert.ok(edge.sourceId, `pathway edge ${edge.id} must carry a source`);
  }

  const edgeIds = new Set(pack.stationPathwayEdges.map(({ id }) => id));
  const unfounded = pack.transferRules.filter((rule) =>
    !metricByDirection.has(`${rule.fromStationId}\0${rule.fromLineId}\0${rule.toLineId}`));
  assert.ok(unfounded.length > 0, "fixture must contain transfer pairs without official metrics");
  for (const rule of unfounded) {
    assert.equal(rule.pathwayEdgeId, null, `rule ${rule.id} must not reference a pathway edge`);
    assert.equal(rule.strictStepFreePathwayEdgeId, null, `rule ${rule.id} must not reference a step-free edge`);
    assert.equal(rule.verificationStatus, "UNVERIFIED", `rule ${rule.id} must stay UNVERIFIED`);
    assert.equal(rule.sourceId, "", `rule ${rule.id} must not claim a source`);
    assert.equal(rule.minTransferSeconds, 0, `rule ${rule.id} must not carry an estimated transfer time`);
  }
  for (const rule of pack.transferRules) {
    if (rule.pathwayEdgeId !== null) assert.ok(edgeIds.has(rule.pathwayEdgeId), `rule ${rule.id} references a missing edge`);
  }
  assert.equal(pack.minimumTableRows.station_pathway_edges, pack.stationPathwayEdges.length);
});

test("#872 S1 MOLIT 환승 이동 원천은 거리·시간·무단차 간선에 쓰지 않는다(추정 공식·다른 방향 대체·AVAILABLE 단정 금지)", async () => {
  const { result, metricByDirection } = await preparedTransferEvidence();
  const pack = result.finalPack;
  const molitStations = new Set(MOLIT_ESTIMATE_STATION_IDS);

  assert.deepEqual(pack.stationPathwayEdges.filter(({ sourceId }) => sourceId === MOLIT_TRANSFER_SOURCE_ID).map(({ id }) => id), []);
  // #872 S3: 동래(1↔4호선)는 부산교통공사 공식 환승 행이 생겼다. 이 역들의 경로 행은 그 공식 원천에서만 나온다.
  // 거제·벡스코(동해선 외부 코드)는 공식 행을 역 코드로 매핑할 수 없어 여전히 경로 행이 없다.
  assert.deepEqual(pack.stationPathwayEdges.filter(({ id, sourceId }) => [...molitStations].some((stationId) => id.includes(stationId))
    && sourceId !== BUSAN_TRANSFER_SOURCE_ID).map(({ id }) => id), []);
  assert.deepEqual(pack.stationPathwayEdges.filter(({ id }) => ["station-623ba7995f56", "station-fbcc387e1db9"].some((stationId) => id.includes(stationId)))
    .map(({ id }) => id), []);
  for (const rule of pack.transferRules.filter(({ fromStationId }) => molitStations.has(fromStationId))) {
    const official = metricByDirection.get(`${rule.fromStationId}\0${rule.fromLineId}\0${rule.toLineId}`);
    if (official) {
      assert.equal(official.sourceId, BUSAN_TRANSFER_SOURCE_ID, `rule ${rule.id} may only be backed by the Busan official source`);
      assert.equal(rule.sourceId, BUSAN_TRANSFER_SOURCE_ID);
      assert.equal(rule.minTransferSeconds, official.officialDurationSeconds, `rule ${rule.id} must carry the official source value only`);
      continue;
    }
    assert.equal(rule.sourceId, "", `MOLIT rule ${rule.id} must not claim a source`);
    assert.equal(rule.verificationStatus, "UNVERIFIED", `MOLIT rule ${rule.id} must stay UNVERIFIED`);
    assert.equal(rule.minTransferSeconds, 0, `MOLIT rule ${rule.id} must not carry max(120, n*30) estimate`);
  }
  // 무단차 간선은 공식 경로와 공식 거리가 함께 있을 때만 만든다. 현재 그런 원천은 없다.
  assert.deepEqual(pack.stationPathwayEdges.filter(({ requiresElevator }) => requiresElevator).map(({ id }) => id), []);
  assert.deepEqual(pack.stationPathwayEdges.filter(({ accessibilityStatus }) => accessibilityStatus === "AVAILABLE").map(({ id }) => id), []);
  assert.deepEqual(pack.transferRules.filter(({ strictStepFreePathwayEdgeId }) => strictStepFreePathwayEdgeId !== null).map(({ id }) => id), []);

  const molitRouteTransfers = result.routeInput.routeEdges.filter(({ edgeType, fromNodeId }) =>
    edgeType === "IN_STATION_TRANSFER" && molitStations.has(fromNodeId.split(":")[0]));
  assert.deepEqual(molitRouteTransfers.filter(({ fromNodeId, toNodeId }) => {
    const [stationId, fromLineId] = fromNodeId.split(":");
    return metricByDirection.get(`${stationId}\0${fromLineId}\0${toNodeId.split(":")[1]}`)?.sourceId !== BUSAN_TRANSFER_SOURCE_ID;
  }).map(({ edgeId }) => edgeId), []);
});

test("#872 S1 서울 환승 경로 행은 같은 방향 공식 지표의 sourceRecordSha256·거리·시간과 같고, 역방향(DERIVED_RECIPROCAL) 쌍은 경로 행 없이 route edge만 유지한다", async () => {
  const { result, metrics, metricByDirection, edgeDirection } = await preparedTransferEvidence();
  const pack = result.finalPack;
  const sourceRecordHashes = new Set(metrics.map(({ sourceRecordSha256 }) => sourceRecordSha256));
  const officialMetrics = metrics.filter(({ metricProvenance }) => metricProvenance === "OFFICIAL_SOURCE");
  const derivedMetrics = metrics.filter(({ metricProvenance }) => metricProvenance === "DERIVED_RECIPROCAL");
  assert.ok(derivedMetrics.length > 0, "fixture must contain derived reciprocal metrics (강남·까치산)");
  assert.equal(officialMetrics.length + derivedMetrics.length, metrics.length);

  // production pathway 계약은 DERIVED_RECIPROCAL을 받지 않는다(#872 D4 보완). 경로 행은 공식 지표에만 만든다.
  assert.equal(pack.stationPathwayEdges.length, officialMetrics.length, "one official walk edge per OFFICIAL_SOURCE metric direction");
  for (const edge of pack.stationPathwayEdges) {
    const metric = metricByDirection.get(edgeDirection(edge));
    assert.equal(metric.metricProvenance, "OFFICIAL_SOURCE", `edge ${edge.id} must not use a derived reciprocal value`);
    // #872 S3: 경로 행의 원천 id는 그 방향 공식 지표의 원천(서울교통공사 또는 부산교통공사)과 같아야 한다.
    assert.equal(edge.sourceId, metric.sourceId);
    assert.equal(edge.provenanceKind, "OFFICIAL_SOURCE");
    assert.equal(edge.verificationStatus, "VERIFIED");
    assert.ok(sourceRecordHashes.has(edge.providerRecordHash), `edge ${edge.id} hash must exist in metrics`);
    assert.equal(edge.providerRecordHash, metric.sourceRecordSha256, `edge ${edge.id} hash must equal its direction metric`);
    assert.equal(edge.evidenceHash, metric.sourceRecordSha256);
    assert.equal(edge.durationSeconds, metric.officialDurationSecondsReference);
    assert.equal(edge.distanceMeters, metric.distanceMeters);
  }
  for (const rule of pack.transferRules.filter(({ pathwayEdgeId }) => pathwayEdgeId !== null)) {
    const metric = metricByDirection.get(`${rule.fromStationId}\0${rule.fromLineId}\0${rule.toLineId}`);
    assert.equal(metric?.metricProvenance, "OFFICIAL_SOURCE", `rule ${rule.id} must reference only an official pathway edge`);
    assert.equal(rule.sourceId, metric.sourceId);
    assert.equal(rule.verificationStatus, "VERIFIED");
    assert.equal(rule.minTransferSeconds, metric.officialDurationSecondsReference);
  }

  const routeTransfers = new Map(result.routeInput.routeEdges
    .filter(({ edgeType }) => edgeType === "IN_STATION_TRANSFER")
    .map((edge) => [edge.edgeId, edge]));
  for (const metric of derivedMetrics) {
    const key = `${metric.stationId}-${metric.fromLineId}-${metric.toLineId}`;
    assert.equal(pack.stationPathwayEdges.some(({ id }) => id.startsWith(`pathway-edge-${key}-`)), false, `derived pair ${key} must not emit a pathway row`);
    const rule = pack.transferRules.find(({ id }) => id === `rule-transfer-${key}`);
    assert.ok(rule, `derived pair ${key} keeps its transfer rule`);
    assert.equal(rule.pathwayEdgeId, null);
    assert.equal(rule.strictStepFreePathwayEdgeId, null);
    assert.equal(rule.verificationStatus, "UNVERIFIED", `derived pair ${key} must not be presented as verified official`);
    // 길찾기 route edge는 #350에서 승인된 역방향 지표 값을 그대로 쓴다(길찾기 동작 변경 없음).
    const routeEdge = routeTransfers.get(`transfer-${key}`);
    assert.ok(routeEdge, `derived pair ${key} keeps its route edge`);
    assert.equal(routeEdge.durationSeconds, metric.officialDurationSecondsReference);
    assert.equal(routeEdge.distanceMeters, metric.distanceMeters);
  }
});

test("#872 S1 route-edge input은 공식 지표가 없는 역내 환승을 0s/0m로 두지 않고 뺀다(D1)", async () => {
  const { result, metrics, metricByDirection } = await preparedTransferEvidence();
  const transfers = result.routeInput.routeEdges.filter(({ edgeType }) => edgeType === "IN_STATION_TRANSFER");

  assert.equal(transfers.length, metrics.length);
  for (const edge of transfers) {
    const [fromStationId, fromLineId] = edge.fromNodeId.split(":");
    const [toStationId, toLineId] = edge.toNodeId.split(":");
    assert.equal(fromStationId, toStationId);
    const metric = metricByDirection.get(`${fromStationId}\0${fromLineId}\0${toLineId}`);
    assert.ok(metric, `route transfer ${edge.edgeId} has no official metric`);
    assert.equal(edge.durationSeconds, metric.officialDurationSecondsReference);
    assert.equal(edge.distanceMeters, metric.distanceMeters);
  }
  assert.deepEqual(transfers.filter(({ durationSeconds, distanceMeters }) => durationSeconds === 0 || distanceMeters === 0)
    .map(({ edgeId }) => edgeId), []);
});

// #872 S3(QA 결정 2026-10-02): 부산교통공사 원천의 환승 행(1~4호선 내부)을 공식 환승 거리·시간으로 쓴다.
// 경로 행·규칙·route edge는 fan-in이 고른 부산 원천 head에 결속되고, 값은 원천 그대로(100m·분 단위)다.
test("#872 S3 부산교통공사 공식 환승 행은 fan-in head에 결속된 OFFICIAL_SOURCE 경로 행·규칙·route edge가 된다", async () => {
  const { result, metrics, edgeDirection } = await preparedTransferEvidence();
  const pack = result.finalPack;
  const fanIn = JSON.parse((await pinnedRead("tools/datapack/release/current-five-region-source-fan-in.json")).toString("utf8"));
  const head = fanIn.selectedSources.find(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID);
  const busanMetrics = metrics.filter(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID);
  const seoulOfficial = metrics.filter(({ sourceId, metricProvenance }) => sourceId === SEOUL_TRANSFER_SOURCE_ID && metricProvenance === "OFFICIAL_SOURCE");
  assert.equal(busanMetrics.length, 12);
  assert.equal(new Set(busanMetrics.map(({ stationId }) => stationId)).size, 6);

  const busanEdges = pack.stationPathwayEdges.filter(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID);
  assert.equal(busanEdges.length, busanMetrics.length);
  assert.equal(pack.stationPathwayEdges.filter(({ sourceId }) => sourceId === SEOUL_TRANSFER_SOURCE_ID).length, seoulOfficial.length,
    "서울 경로 행은 그대로다");
  const busanByDirection = new Map(busanMetrics.map((metric) => [`${metric.stationId}\0${metric.fromLineId}\0${metric.toLineId}`, metric]));
  for (const edge of busanEdges) {
    const metric = busanByDirection.get(edgeDirection(edge));
    assert.ok(metric, `Busan edge ${edge.id} has no Busan official metric`);
    assert.equal(edge.sourceSnapshotId, head.snapshotId);
    assert.equal(edge.lastVerifiedAt, head.capturedAt);
    assert.equal(edge.provenanceKind, "OFFICIAL_SOURCE");
    assert.equal(edge.verificationStatus, "VERIFIED");
    assert.equal(edge.providerRecordHash, metric.sourceRecordSha256);
    assert.equal(edge.evidenceHash, metric.sourceRecordSha256);
    assert.equal(edge.distanceMeters, metric.distanceMeters);
    assert.equal(edge.durationSeconds, metric.officialDurationSeconds);
    assert.equal(edge.distanceMeters % 100, 0, "원천 거리는 100m 단위다");
    assert.equal(edge.durationSeconds % 60, 0, "원천 시간은 분 단위다");
    assert.equal(edge.requiresElevator, false);
    assert.equal(edge.accessibilityStatus, "UNKNOWN", "원천은 무단차 여부를 주지 않는다");
  }
  for (const metric of busanMetrics) {
    const key = `${metric.stationId}-${metric.fromLineId}-${metric.toLineId}`;
    const rule = pack.transferRules.find(({ id }) => id === `rule-transfer-${key}`);
    assert.equal(rule.sourceId, BUSAN_TRANSFER_SOURCE_ID);
    assert.equal(rule.verificationStatus, "VERIFIED");
    assert.equal(rule.pathwayEdgeId, `pathway-edge-${key}-walk`);
    assert.equal(rule.strictStepFreePathwayEdgeId, null);
    assert.equal(rule.minTransferSeconds, metric.officialDurationSeconds);
    const routeEdge = result.routeInput.routeEdges.find(({ edgeId }) => edgeId === `transfer-${key}`);
    assert.equal(routeEdge.edgeType, "IN_STATION_TRANSFER");
    assert.equal(routeEdge.durationSeconds, metric.officialDurationSeconds);
    assert.equal(routeEdge.distanceMeters, metric.distanceMeters);
  }

  // 경로 행이 가리키는 원천은 팩 sourceInventory에 있어야 한다(production pathway 계약).
  const packSource = pack.sourceInventory.find(({ id }) => id === BUSAN_TRANSFER_SOURCE_ID);
  assert.ok(packSource, "Busan transfer source must be in the pack sourceInventory");
  assert.equal(packSource.updatedAt, head.capturedAt);
  assert.equal(packSource.redistributionAllowed, true);
  // 리뷰 F3: 팩 원천 설명은 이 원천이 실제로 채우는 환승 표와 공식 환승 도메인을 담는다. 값은 inventory에서 유도한다:
  // 필드 = inventory fieldsProvided + 이 원천을 인용하는 팩 표, 도메인 = inventory 도메인 + 공식 환승 거리·시간 원천의 도메인.
  const inventory = JSON.parse((await pinnedRead("tools/datapack/source-inventory.json")).toString("utf8"));
  const busanInventory = inventory.sources.find(({ id }) => id === BUSAN_TRANSFER_SOURCE_ID);
  const seoulInventory = inventory.sources.find(({ id }) => id === SEOUL_TRANSFER_SOURCE_ID);
  assert.deepEqual(packSource.fields, [...busanInventory.fieldsProvided, "station_pathway_edges", "transfer_rules"]);
  assert.deepEqual(packSource.coverageScope, {
    ...busanInventory.coverageScope,
    sourceDomains: [...busanInventory.coverageScope.sourceDomains, ...seoulInventory.coverageScope.sourceDomains],
  });
  assert.ok(pack.stationPathwayEdges.some(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID));
  assert.ok(pack.transferRules.some(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID));
});

test("#872 S3 생성기는 커밋된 부산 환승 지표가 fan-in head·재계산과 다르면 명시적으로 실패한다", async () => {
  const readJson = async (relative) => JSON.parse((await pinnedRead(relative)).toString("utf8"));
  const fanIn = await readJson("tools/datapack/release/current-five-region-source-fan-in.json");
  const sourceInventory = await readJson("tools/datapack/source-inventory.json");
  const read = (relative) => pinnedRead(relative);
  const resolved = await resolveBusanTransferMetrics({ fanIn, sourceInventory, read });
  assert.equal(resolved.metrics.length, 12);
  assert.equal(resolved.head.snapshotId, fanIn.selectedSources.find(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID).snapshotId);

  const tamperedRead = async (relative) => {
    const bytes = await read(relative);
    if (relative !== BUSAN_TRANSFER_METRICS_PATH) return bytes;
    return Buffer.from(bytes.toString("utf8").replace("\"officialDurationSeconds\":120", "\"officialDurationSeconds\":60"));
  };
  await assert.rejects(resolveBusanTransferMetrics({ fanIn, sourceInventory, read: tamperedRead }),
    /nationwide candidate Busan transfer metrics differ from the rebuild/);

  const otherHead = structuredClone(fanIn);
  otherHead.selectedSources.find(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID).rawSha256 = "0".repeat(64);
  await assert.rejects(resolveBusanTransferMetrics({ fanIn: otherHead, sourceInventory, read }),
    /nationwide candidate Busan transfer metrics do not match the fan-in head/);
});

// #872 S3 리뷰 F1: 한 환승 방향을 서울교통공사·부산교통공사 두 원천이 함께 주장하면 어느 값도 고르지 않고 실패한다.
test("#872 S3 한 환승 방향을 두 공식 원천이 함께 주장하면 후보 생성이 실패한다", () => {
  const metric = { stationId: "station-1fc7a7c971c8", fromLineId: "line-ab1a041f6266", toLineId: "line-eb7b47920390" };
  const seoul = { sourceId: SEOUL_TRANSFER_SOURCE_ID, sourceSnapshotId: "seoul-snapshot", lastVerifiedAt: "2026-08-15T09:40:38.817Z",
    metrics: [{ ...metric, officialDurationSecondsReference: 90 }], durationOf: (m) => m.officialDurationSecondsReference };
  const busan = { sourceId: BUSAN_TRANSFER_SOURCE_ID, sourceSnapshotId: "busan-snapshot", lastVerifiedAt: "2026-10-01T04:15:27.569Z",
    metrics: [{ ...metric, officialDurationSeconds: 120 }], durationOf: (m) => m.officialDurationSeconds };

  const separate = officialTransferMetricsByDirection([seoul, { ...busan, metrics: [{ ...metric, fromLineId: metric.toLineId, toLineId: metric.fromLineId, officialDurationSeconds: 120 }] }]);
  assert.equal(separate.size, 2);
  assert.deepEqual(separate.get(`${metric.stationId}:${metric.fromLineId}->${metric.toLineId}`).sourceId, SEOUL_TRANSFER_SOURCE_ID);
  assert.equal(separate.get(`${metric.stationId}:${metric.toLineId}->${metric.fromLineId}`).durationSeconds, 120);

  assert.throws(() => officialTransferMetricsByDirection([seoul, busan]),
    /nationwide candidate transfer metric is claimed by two sources: station-1fc7a7c971c8:line-ab1a041f6266->line-eb7b47920390/);
  assert.throws(() => officialTransferMetricsByDirection([{ ...busan, metrics: [...busan.metrics, ...busan.metrics] }]),
    /claimed by two sources/);
});

// #876(QA 결정 2026-10-02): 서울교통공사 실측 환승시간(15098252)은 공식 환승 시간 원천이다. 메인 결정 B(2026-10-02):
// - 서울교통공사 거리 원천과 겹치는 방향은 시간 = 15098252 실측, 거리 = 서울교통공사 공식 거리다. 두 원천을 모두 기록한다.
// - #878(QA 결정 2026-10-02, 스키마 v20 계획 대체): 거리 없이 시간만 있는 방향은 거리 = round(실측초 × 1.2)m로 유도한다.
//   1.2 m/s는 표준 보행속도 앵커(#1700)다. 유도값임을 표기하고, 거리 원천이 있는 방향에는 유도를 쓰지 않는다.
const MEASURED_TRANSFER_SOURCE_ID = "seoul-metro-transfer-car-door-duration";
function precedenceFixture() {
  const seoulMetric = { stationId: "station-a", fromLineId: "line-1", toLineId: "line-2", distanceMeters: 120, officialDurationSecondsReference: 100,
    metricProvenance: "OFFICIAL_SOURCE", sourceRecordSha256: "a".repeat(64) };
  const seoulReverse = { ...seoulMetric, fromLineId: "line-2", toLineId: "line-1", metricProvenance: "DERIVED_RECIPROCAL" };
  const officialByDirection = officialTransferMetricsByDirection([{ sourceId: SEOUL_TRANSFER_SOURCE_ID, sourceSnapshotId: "seoul-snapshot",
    lastVerifiedAt: "2026-08-15T09:40:38.817Z", metrics: [seoulMetric, seoulReverse], durationOf: (m) => m.officialDurationSecondsReference }]);
  const measuredMetric = (fromLineId, toLineId, seconds, stationId = "station-a") => ({ stationId, fromLineId, toLineId, measuredDurationSeconds: seconds,
    distanceMeters: null, metricProvenance: "OFFICIAL_SOURCE", measurement: "MEASURED", sourceRecordSha256: sha256(`${stationId}${fromLineId}${toLineId}`) });
  const measured = { sourceId: MEASURED_TRANSFER_SOURCE_ID, sourceSnapshotId: "measured-snapshot", lastVerifiedAt: "2026-10-01T16:33:24.036Z",
    metrics: [measuredMetric("line-1", "line-2", 214), measuredMetric("line-2", "line-1", 0), measuredMetric("line-1", "line-3", 300, "station-b"),
      measuredMetric("line-3", "line-1", 311, "station-b"), measuredMetric("line-1", "line-4", 5, "station-b"), measuredMetric("line-1", "line-4", 0, "station-c")] };
  return { officialByDirection, measured, seoulMetric, measuredMetric };
}

test("#876 겹치는 방향은 시간=실측 원천, 거리=서울교통공사 공식 거리이고 두 원천의 레코드 hash를 함께 결속한다", () => {
  const { officialByDirection, measured, seoulMetric } = precedenceFixture();
  const { byDirection } = applyMeasuredTransferTimePrecedence({ officialByDirection, measured });
  const merged = byDirection.get("station-a:line-1->line-2");
  assert.equal(merged.durationSeconds, 214, "시간은 실측 원천이 이긴다");
  assert.equal(merged.metric.distanceMeters, 120, "거리는 서울교통공사 공식 거리를 유지한다");
  assert.equal(merged.metric.metricProvenance, "OFFICIAL_SOURCE");
  assert.equal(merged.sourceId, MEASURED_TRANSFER_SOURCE_ID);
  assert.equal(merged.sourceSnapshotId, "measured-snapshot");
  assert.equal(merged.lastVerifiedAt, "2026-10-01T16:33:24.036Z");
  assert.deepEqual(merged.distanceSource, { sourceId: SEOUL_TRANSFER_SOURCE_ID, sourceSnapshotId: "seoul-snapshot",
    sourceRecordSha256: seoulMetric.sourceRecordSha256, metricProvenance: "OFFICIAL_SOURCE" });
  assert.equal(merged.durationSourceRecordSha256, measured.metrics[0].sourceRecordSha256);
  assert.equal(merged.metric.sourceRecordSha256, sha256(JSON.stringify({
    distanceSourceRecordSha256: seoulMetric.sourceRecordSha256, durationSourceRecordSha256: measured.metrics[0].sourceRecordSha256,
  })));
  // 역방향(DERIVED_RECIPROCAL) 거리와 겹치면 거리 표기는 역방향으로 남는다(경로 행 없이 route edge만, D4 보완). 0초 실측도 값이다.
  const reverse = byDirection.get("station-a:line-2->line-1");
  assert.equal(reverse.durationSeconds, 0);
  assert.equal(reverse.metric.metricProvenance, "DERIVED_RECIPROCAL");
  // #878: 거리 원천이 있는 방향은 표준 보행속도 유도를 쓰지 않는다(공식 거리 그대로, 유도 표기 없음).
  for (const overlap of [merged, reverse]) {
    assert.equal(overlap.distanceDerivation, undefined, "거리 원천이 있는 방향에 유도 표기가 붙으면 안 된다");
    assert.equal(overlap.derivationPaceMetersPerSecond, undefined);
  }
  assert.equal(reverse.metric.distanceMeters, 120, "역방향 거리도 거리 원천 값 그대로다");
});

// #878(QA 결정 2026-10-02): 시간만 있는 실측 방향의 거리 = round(실측초 × 1.2)m. 유도값임을 표기하고 실측 레코드 hash와 함께 결속한다.
test("#878 시간만 있는 실측 방향은 거리 = round(실측초 × 1.2)이고, 유도 표기가 붙어 공식 측정 거리와 구별된다", () => {
  const { officialByDirection, measured } = precedenceFixture();
  const { byDirection, derivedDistanceDirections } = applyMeasuredTransferTimePrecedence({ officialByDirection, measured });
  const expected = [["station-b", "line-1", "line-3", 300, 360], ["station-b", "line-3", "line-1", 311, 373], ["station-b", "line-1", "line-4", 5, 6]];
  for (const [stationId, fromLineId, toLineId, seconds, meters] of expected) {
    const timed = measured.metrics.find((metric) => metric.stationId === stationId && metric.fromLineId === fromLineId && metric.toLineId === toLineId);
    const entry = byDirection.get(`${stationId}:${fromLineId}->${toLineId}`);
    assert.ok(entry, `${stationId} ${fromLineId}->${toLineId} must be usable with a derived distance`);
    assert.equal(entry.durationSeconds, seconds, "시간은 실측값 그대로다");
    assert.equal(entry.metric.distanceMeters, meters, "거리 = round(실측초 × 1.2)");
    assert.equal(entry.metric.metricProvenance, "OFFICIAL_SOURCE", "근거(시간)는 공식 실측 원천이다");
    assert.equal(entry.sourceId, MEASURED_TRANSFER_SOURCE_ID);
    assert.equal(entry.sourceSnapshotId, "measured-snapshot");
    assert.equal(entry.lastVerifiedAt, "2026-10-01T16:33:24.036Z");
    assert.equal(entry.distanceDerivation, "STANDARD_PACE_FROM_MEASURED_TIME");
    assert.equal(entry.derivationPaceMetersPerSecond, 1.2);
    assert.equal(entry.distanceSource, undefined, "유도 거리는 거리 원천을 주장하지 않는다");
    assert.equal(entry.durationSourceRecordSha256, timed.sourceRecordSha256);
    const binding = sha256(JSON.stringify({ derivationPaceMetersPerSecond: 1.2, distanceDerivation: "STANDARD_PACE_FROM_MEASURED_TIME", durationSourceRecordSha256: timed.sourceRecordSha256 }));
    assert.equal(entry.metric.sourceRecordSha256, binding, "레코드 hash는 유도 표기와 실측 레코드 hash의 결속이다");
    assert.notEqual(entry.metric.sourceRecordSha256, timed.sourceRecordSha256, "유도 거리 행은 실측 레코드 hash만으로 보이면 안 된다");
  }
  assert.deepEqual(derivedDistanceDirections.map(({ stationId, fromLineId, toLineId, measuredDurationSeconds, distanceMeters }) =>
    [stationId, fromLineId, toLineId, measuredDurationSeconds, distanceMeters]), expected);
});

// #878: 실측 0초 방향은 유도 거리도 0이다. 서버 근거 판별(distance > 0 || duration > 0)이 0/0을 버리므로 값을 만들지 않고 사용 불가로 남긴다.
test("#878 시간만 있는 실측 0초 방향은 거리를 만들지 않고 사용 불가 목록에 남긴다", () => {
  const { officialByDirection, measured } = precedenceFixture();
  const { byDirection, derivedDistanceDirections, unavailableDirections } = applyMeasuredTransferTimePrecedence({ officialByDirection, measured });
  assert.equal(byDirection.has("station-c:line-1->line-4"), false, "0초·0m 방향은 후보에 넣지 않는다");
  assert.equal(derivedDistanceDirections.some(({ stationId }) => stationId === "station-c"), false);
  assert.deepEqual(unavailableDirections.map(({ stationId, fromLineId, toLineId, measuredDurationSeconds, reason }) => [stationId, fromLineId, toLineId, measuredDurationSeconds, reason]),
    [["station-c", "line-1", "line-4", 0, "ZERO_MEASURED_DURATION"]]);
  // 거리 원천과 겹치는 0초 실측은 거리 원천이 있으므로 그대로 쓴다(유도 없음).
  assert.equal(byDirection.get("station-a:line-2->line-1").durationSeconds, 0);
});

test("#876 실측 원천이 서울교통공사 거리 원천이 아닌 공식 원천(부산)과 겹치거나 계약이 다르면 실패한다", () => {
  const { measured, measuredMetric } = precedenceFixture();
  const busanByDirection = officialTransferMetricsByDirection([{ sourceId: BUSAN_TRANSFER_SOURCE_ID, sourceSnapshotId: "busan-snapshot",
    lastVerifiedAt: "2026-10-01T04:15:27.569Z", durationOf: (m) => m.officialDurationSeconds,
    metrics: [{ stationId: "station-a", fromLineId: "line-1", toLineId: "line-2", distanceMeters: 100, officialDurationSeconds: 120, metricProvenance: "OFFICIAL_SOURCE", sourceRecordSha256: "b".repeat(64) }] }]);
  assert.throws(() => applyMeasuredTransferTimePrecedence({ officialByDirection: busanByDirection, measured }),
    /measured transfer time overlaps a non-distance official source: station-a:line-1->line-2/);
  const { officialByDirection } = precedenceFixture();
  for (const patch of [{ distanceMeters: 0 }, { measurement: "ESTIMATED" }, { metricProvenance: "DERIVED_RECIPROCAL" }, { measuredDurationSeconds: -1 }, { measuredDurationSeconds: null }]) {
    assert.throws(() => applyMeasuredTransferTimePrecedence({ officialByDirection, measured: { ...measured, metrics: [{ ...measuredMetric("line-1", "line-2", 214), ...patch }] } }),
      /measured transfer metric contract mismatch/);
  }
  assert.throws(() => applyMeasuredTransferTimePrecedence({ officialByDirection, measured: { ...measured, metrics: [measured.metrics[0], measured.metrics[0]] } }),
    /measured transfer direction is duplicated/);
});

// #878: 시간만 있는 방향(94)은 거리 = round(실측초 × 1.2)로 유도한 VERIFIED 공식 시간 환승이 된다. 실측 0초 방향(중랑 경의중앙→경춘)만 사용 불가로 남는다.
const ZERO_MEASURED_DIRECTION = "station-edf782c1647a-line-6e39be0cb6e2-line-54a7b980b7c3";
test("#876 #878 전국 후보는 겹치는 방향에 실측 시간·서울 거리를, 시간만 있는 방향에 실측 시간·유도 거리를 쓰고, 팩 원천 목록에 실측 원천을 싣는다", async () => {
  const { result, metricByDirection, measuredByDirection } = await preparedTransferEvidence();
  const pack = result.finalPack;
  const routeTransfers = new Map(result.routeInput.routeEdges.filter(({ edgeType }) => edgeType === "IN_STATION_TRANSFER").map((edge) => [edge.edgeId, edge]));
  let overlapping = 0;
  let timeOnly = 0;
  for (const [key, timed] of measuredByDirection) {
    assert.equal(timed.distanceMeters, null, "실측 원천은 거리를 주지 않는다");
    const id = `${timed.stationId}-${timed.fromLineId}-${timed.toLineId}`;
    const rule = pack.transferRules.find(({ id: ruleId }) => ruleId === `rule-transfer-${id}`);
    assert.ok(rule, `measured direction ${id} must be a canonical transfer pair`);
    if (metricByDirection.get(key)?.sourceId === MEASURED_SOURCE_ID && metricByDirection.get(key).distanceDerivation === undefined) {
      overlapping += 1;
      assert.equal(routeTransfers.get(`transfer-${id}`).durationSeconds, timed.measuredDurationSeconds);
      assert.equal(rule.minTransferSeconds, timed.measuredDurationSeconds);
      assert.equal(rule.sourceId, MEASURED_SOURCE_ID);
      continue;
    }
    timeOnly += 1;
    if (timed.measuredDurationSeconds === 0) {
      assert.equal(id, ZERO_MEASURED_DIRECTION);
      assert.equal(routeTransfers.has(`transfer-${id}`), false, "0초·0m 방향은 서버 근거 판별을 통과하지 못하므로 route edge를 만들지 않는다");
      assert.equal(pack.stationPathwayEdges.some(({ id: edgeId }) => edgeId.startsWith(`pathway-edge-${id}-`)), false);
      assert.deepEqual([rule.verificationStatus, rule.sourceId, rule.minTransferSeconds, rule.pathwayEdgeId], ["UNVERIFIED", "", 0, null]);
      continue;
    }
    const derivedMeters = Math.round(timed.measuredDurationSeconds * 1.2);
    const routeEdge = routeTransfers.get(`transfer-${id}`);
    assert.ok(routeEdge, `time-only direction ${id} must be a route edge with a derived distance`);
    assert.deepEqual([routeEdge.durationSeconds, routeEdge.distanceMeters], [timed.measuredDurationSeconds, derivedMeters]);
    const edge = pack.stationPathwayEdges.find(({ id: edgeId }) => edgeId === `pathway-edge-${id}-walk`);
    assert.ok(edge, `time-only direction ${id} must be a VERIFIED pathway row`);
    assert.deepEqual([edge.durationSeconds, edge.distanceMeters, edge.sourceId, edge.provenanceKind, edge.verificationStatus],
      [timed.measuredDurationSeconds, derivedMeters, MEASURED_SOURCE_ID, "OFFICIAL_SOURCE", "VERIFIED"]);
    const binding = sha256(JSON.stringify({ derivationPaceMetersPerSecond: 1.2, distanceDerivation: DISTANCE_DERIVATION, durationSourceRecordSha256: timed.sourceRecordSha256 }));
    assert.deepEqual([edge.providerRecordHash, edge.evidenceHash], [binding, binding], `derived row ${id} must bind the derivation marker`);
    assert.deepEqual([rule.verificationStatus, rule.sourceId, rule.minTransferSeconds, rule.pathwayEdgeId],
      ["VERIFIED", MEASURED_SOURCE_ID, timed.measuredDurationSeconds, `pathway-edge-${id}-walk`]);
  }
  assert.deepEqual([overlapping, timeOnly], [169, 94]);
  const measuredEdges = pack.stationPathwayEdges.filter(({ sourceId }) => sourceId === MEASURED_SOURCE_ID);
  assert.equal(measuredEdges.length, 124 + 93, "서울 OFFICIAL_SOURCE 거리와 겹치는 방향(124)과 유도 거리 방향(93)이 경로 행이 된다");
  const head = JSON.parse((await pinnedRead("tools/datapack/release/source-snapshots.json")).toString("utf8")).filter(({ sourceId }) => sourceId === MEASURED_SOURCE_ID).at(-1);
  for (const edge of measuredEdges) {
    assert.equal(edge.sourceSnapshotId, head.snapshotId);
    assert.equal(edge.lastVerifiedAt, head.capturedAt);
  }
  const packSource = pack.sourceInventory.find(({ id }) => id === MEASURED_SOURCE_ID);
  assert.ok(packSource, "실측 원천은 팩 sourceInventory에 있어야 한다(production pathway 계약)");
  assert.equal(packSource.updatedAt, head.capturedAt);
  assert.ok(packSource.fields.includes("station_pathway_edges") && packSource.fields.includes("transfer_rules"));
});

test("#881 applyMeasuredTransferTimePrecedence는 유도 방향 목록에 역·노선명, 최소·최대 시간, 프로필별 조합 기준을 남기고 계약을 검증한다", () => {
  const { officialByDirection, measuredMetric } = precedenceFixture();
  const customMeasured = {
    sourceId: MEASURED_TRANSFER_SOURCE_ID,
    sourceSnapshotId: "measured-snapshot",
    lastVerifiedAt: "2026-10-01T16:33:24.036Z",
    metrics: [
      {
        ...measuredMetric("line-1", "line-3", 3, "station-b"),
        stationNameKo: "금정",
        fromLineNameKo: "1호선",
        toLineNameKo: "4호선",
        minDurationSeconds: 3,
        maxDurationSeconds: 114,
        medianDurationSeconds: 56,
        durationSpreadSeconds: 111,
        fastTransferHints: [{ sourceRowNumber: "922" }],
        slowTransferHints: [{ sourceRowNumber: "923" }],
      },
      {
        ...measuredMetric("line-1", "line-4", 0, "station-c"),
        stationNameKo: "중랑",
        fromLineNameKo: "경의중앙",
        toLineNameKo: "경춘",
        minDurationSeconds: 0,
        maxDurationSeconds: 60,
        medianDurationSeconds: 0,
        durationSpreadSeconds: 60,
        fastTransferHints: [{ sourceRowNumber: "714" }, { sourceRowNumber: "716" }],
        slowTransferHints: [{ sourceRowNumber: "713" }],
      },
    ],
  };
  const { derivedDistanceDirections, unavailableDirections } = applyMeasuredTransferTimePrecedence({
    officialByDirection,
    measured: customMeasured,
  });
  assert.equal(derivedDistanceDirections.length, 1);
  const [geumjeong] = derivedDistanceDirections;
  assert.equal(geumjeong.directionKey, "station-b:line-1->line-3");
  assert.equal(geumjeong.stationNameKo, "금정");
  assert.equal(geumjeong.fromLineNameKo, "1호선");
  assert.equal(geumjeong.toLineNameKo, "4호선");
  assert.equal(geumjeong.measuredDurationSeconds, 3);
  assert.equal(geumjeong.minDurationSeconds, 3);
  assert.equal(geumjeong.maxDurationSeconds, 114);
  assert.equal(geumjeong.medianDurationSeconds, 56);
  assert.equal(geumjeong.durationSpreadSeconds, 111);
  assert.equal(geumjeong.distanceMeters, 4);
  assert.equal(geumjeong.minDerivedDistanceMeters, 4);
  assert.equal(geumjeong.maxDerivedDistanceMeters, 137);
  assert.equal(geumjeong.profileCombinations.fastWalk.selectionRule, "MIN_MEASURED_COMBINATION");
  assert.equal(geumjeong.profileCombinations.fastWalk.durationSeconds, 3);
  assert.equal(geumjeong.profileCombinations.fastWalk.derivedDistanceMeters, 4);
  assert.equal(geumjeong.profileCombinations.slowWalk.selectionRule, "MAX_MEASURED_COMBINATION");
  assert.equal(geumjeong.profileCombinations.slowWalk.durationSeconds, 114);
  assert.equal(geumjeong.profileCombinations.slowWalk.derivedDistanceMeters, 137);
  assert.equal(geumjeong.profileCombinations.accessibility.durationSeconds, 114);
  assert.equal(geumjeong.profileCombinations.accessibility.derivedDistanceMeters, 137);

  assert.equal(unavailableDirections.length, 1);
  const [jungnang] = unavailableDirections;
  assert.equal(jungnang.directionKey, "station-c:line-1->line-4");
  assert.equal(jungnang.reason, "ZERO_MEASURED_DURATION");
  assert.equal(jungnang.profileCombinations.fastWalk.status, "UNAVAILABLE");
  assert.equal(jungnang.profileCombinations.fastWalk.reason, "ZERO_MEASURED_DURATION");
  assert.equal(jungnang.profileCombinations.fastWalk.derivedDistanceMeters, null);
  assert.equal(jungnang.profileCombinations.slowWalk.status, "AVAILABLE");
  assert.equal(jungnang.profileCombinations.slowWalk.durationSeconds, 60);
  assert.equal(jungnang.profileCombinations.slowWalk.derivedDistanceMeters, 72);

  // maxDurationSeconds < minDurationSeconds 등 범위 계약이 깨지면 실패해야 한다.
  assert.throws(
    () => applyMeasuredTransferTimePrecedence({
      officialByDirection,
      measured: {
        ...customMeasured,
        metrics: [{ ...customMeasured.metrics[0], minDurationSeconds: 100, maxDurationSeconds: 50 }],
      },
    }),
    /measured transfer metric contract mismatch/,
  );
});

test("#881 전국 후보 preparation과 준비 결과는 유도 환승 거리 93방향(편차 16방향 포함)과 0초 사용 불가 1방향의 프로필별 조합 기준을 영속화한다", async () => {
  const { result } = await preparedTransferEvidence();
  const committedPreparation = JSON.parse((await pinnedRead("tools/datapack/release/nationwide-candidate-preparation.json")).toString("utf8"));
  for (const derivedList of [
    result.derivedDistanceDirections,
    result.preparation.materialization.derivedDistanceDirections,
    committedPreparation.materialization.derivedDistanceDirections,
  ]) {
    assert.ok(Array.isArray(derivedList), "derivedDistanceDirections가 배열로 영속화되어야 한다");
    assert.equal(derivedList.length, 93, "시간만 있는 양수 실측 93방향이 모두 영속화되어야 한다");
    const highSpread = derivedList.filter(({ minDurationSeconds, maxDurationSeconds, durationSpreadSeconds }) =>
      maxDurationSeconds >= minDurationSeconds * 2 && durationSpreadSeconds > 60);
    assert.equal(highSpread.length, 16, "최댓값이 최솟값의 2배 이상이고 차이가 60초를 넘는 16방향이 모두 드러나야 한다");
    const geumjeong = derivedList.find(({ directionKey }) => directionKey === "station-5565cfc07e93:line-472a81add377->seoul-4");
    assert.ok(geumjeong);
    assert.deepEqual(
      [geumjeong.stationNameKo, geumjeong.fromLineNameKo, geumjeong.toLineNameKo, geumjeong.minDurationSeconds, geumjeong.maxDurationSeconds, geumjeong.minDerivedDistanceMeters, geumjeong.maxDerivedDistanceMeters],
      ["금정", "1호선", "4호선", 3, 114, 4, 137],
    );
    assert.equal(geumjeong.profileCombinations.fastWalk.durationSeconds, 3);
    assert.equal(geumjeong.profileCombinations.fastWalk.derivedDistanceMeters, 4);
    assert.equal(geumjeong.profileCombinations.slowWalk.durationSeconds, 114);
    assert.equal(geumjeong.profileCombinations.slowWalk.derivedDistanceMeters, 137);
    const jeongwang = derivedList.find(({ directionKey }) => directionKey === "station-021157f2f07e:line-558d0bd8312d->seoul-4");
    assert.ok(jeongwang);
    assert.deepEqual(
      [jeongwang.stationNameKo, jeongwang.fromLineNameKo, jeongwang.toLineNameKo, jeongwang.minDurationSeconds, jeongwang.maxDurationSeconds, jeongwang.minDerivedDistanceMeters, jeongwang.maxDerivedDistanceMeters],
      ["정왕", "수인분당", "4호선", 30, 132, 36, 158],
    );
  }
  for (const unavailableList of [
    result.unavailableMeasuredTransferDirections,
    result.preparation.materialization.unavailableMeasuredTransferDirections,
    committedPreparation.materialization.unavailableMeasuredTransferDirections,
  ]) {
    assert.ok(Array.isArray(unavailableList));
    assert.equal(unavailableList.length, 1);
    assert.equal(unavailableList[0].directionKey, "station-edf782c1647a:line-6e39be0cb6e2->line-54a7b980b7c3");
    assert.equal(unavailableList[0].reason, "ZERO_MEASURED_DURATION");
    assert.equal(unavailableList[0].profileCombinations.fastWalk.status, "UNAVAILABLE");
    assert.equal(unavailableList[0].profileCombinations.slowWalk.status, "AVAILABLE");
    assert.equal(unavailableList[0].profileCombinations.slowWalk.durationSeconds, 60);
    assert.equal(unavailableList[0].profileCombinations.slowWalk.derivedDistanceMeters, 72);
  }
});


// #876(#866 메인 결정 D1 선행): 역내 환승 간선의 양끝 TRANSFER 칸은 그 간선을 뒷받침하는 공식 환승 원천(서울 거리·서울 실측 시간·부산)의
// 레코드로 닫는다. 증거 필드(원천 id·snapshot·원문 hash·레코드 hash·신선도·라이선스)는 서울 거리 원천과 같은 기준으로 그 원천의 원장에서 온다.
// MOLIT 환승 이동 원천은 새로 닫는 근거로 쓰지 않는다(#872). 근거가 없는 칸은 UNKNOWN으로 남는다.
test("#876 역내 환승 간선 양끝 TRANSFER 칸은 간선을 뒷받침하는 공식 원천(실측·부산) 레코드로 닫히고, MOLIT 근거는 늘지 않는다", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });
  const read = async (relativePath) => JSON.parse((await pinnedRead(relativePath)).toString("utf8"));
  const cells = new Map(result.stationLineInput.evidenceRows.filter(({ domain }) => domain === "TRANSFER")
    .map((row) => [`${row.stationId}:${row.lineId}`, row]));
  const transferEdges = result.routeInput.routeEdges.filter(({ edgeType }) => edgeType === "IN_STATION_TRANSFER");
  const edgeIds = new Set(transferEdges.map(({ edgeId }) => edgeId));
  const endpoints = new Set(transferEdges.flatMap(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]));

  // 1. 양끝이 닫히지 않은 역내 환승 간선은 0개다(이전 73개).
  const open = transferEdges.filter(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]
    .some((node) => cells.get(node)?.state !== "VERIFIED_PRESENT"));
  assert.deepEqual(open.map(({ edgeId }) => edgeId), []);

  // 2. 기대 증거: 서울 거리 원천이 닿는 칸은 기존 그대로, 그 밖의 끝점은 간선을 뒷받침하는 부산·실측 원천의 레코드다.
  const fanIn = await read("tools/datapack/release/current-five-region-source-fan-in.json");
  const busanHead = fanIn.selectedSources.find(({ sourceId }) => sourceId === BUSAN_TRANSFER_SOURCE_ID);
  const measuredRow = (await read("tools/datapack/release/source-snapshots.json")).filter(({ sourceId }) => sourceId === MEASURED_SOURCE_ID).at(-1);
  const measuredInventory = (await read("tools/datapack/source-inventory.json")).sources.find(({ id }) => id === MEASURED_SOURCE_ID);
  assert.equal(measuredInventory.admissionEvidence.snapshotId, measuredRow.snapshotId);
  const seoulCells = new Set((await read(TRANSFER_METRICS_PATH)).metrics
    .flatMap(({ stationId, fromLineId, toLineId }) => [`${stationId}:${fromLineId}`, `${stationId}:${toLineId}`]));
  const backingRecords = (metrics) => {
    const byCell = new Map();
    for (const metric of metrics) {
      if (!edgeIds.has(`transfer-${metric.stationId}-${metric.fromLineId}-${metric.toLineId}`)) continue;
      for (const lineId of [metric.fromLineId, metric.toLineId]) {
        const cell = `${metric.stationId}:${lineId}`;
        byCell.set(cell, [...(byCell.get(cell) ?? []), metric]);
      }
    }
    return byCell;
  };
  const busanRecords = backingRecords((await read(BUSAN_TRANSFER_METRICS_PATH)).metrics);
  const measuredRecords = backingRecords((await read(MEASURED_METRICS_PATH)).metrics);
  const evidence = (row) => [row.state, row.sourceId, row.sourceSnapshotId, row.evidenceRawSha256, row.providerRecordHash,
    row.capturedAt, row.freshUntil, row.provenanceId, row.licenseId, row.evidenceKind, row.evidenceReason];
  let busanClosed = 0;
  let measuredClosed = 0;
  for (const cell of endpoints) {
    if (seoulCells.has(cell)) {
      assert.equal(cells.get(cell).sourceId, SEOUL_TRANSFER_SOURCE_ID, `${cell} keeps the Seoul distance evidence`);
      continue;
    }
    if (busanRecords.has(cell)) {
      busanClosed += 1;
      assert.equal(measuredRecords.has(cell), false);
      assert.deepEqual(evidence(cells.get(cell)), ["VERIFIED_PRESENT", BUSAN_TRANSFER_SOURCE_ID, busanHead.snapshotId, busanHead.rawSha256,
        sha256(canonicalJson(busanRecords.get(cell))), busanHead.capturedAt, busanHead.freshnessExpiresAt, busanHead.rawSha256,
        busanHead.licenseRecordSha256, "OBSERVED", "OFFICIAL_TRANSFER_TOPOLOGY_PRESENT"], `${cell} must be closed by the Busan record`);
      continue;
    }
    assert.ok(measuredRecords.has(cell), `${cell} must be backed by an official transfer source`);
    measuredClosed += 1;
    assert.deepEqual(evidence(cells.get(cell)), ["VERIFIED_PRESENT", MEASURED_SOURCE_ID, measuredRow.snapshotId, measuredRow.rawSha256,
      sha256(canonicalJson(measuredRecords.get(cell))), measuredRow.capturedAt, measuredRow.freshnessExpiresAt, measuredRow.rawSha256,
      measuredInventory.admissionEvidence.licenseEvidenceHash, "OBSERVED", "OFFICIAL_TRANSFER_TOPOLOGY_PRESENT"],
    `${cell} must be closed by the measured record`);
  }
  assert.deepEqual([busanClosed, measuredClosed], [12, 77]);

  // 3. 실측 0초 방향(간선 없음)의 레코드는 칸 근거에 들어가지 않는다.
  const [zeroStation] = ZERO_MEASURED_DIRECTION.split(/-(?=line-|seoul-)/u);
  for (const cell of endpoints) {
    if (!cell.startsWith(`${zeroStation}:`) || cells.get(cell).sourceId !== MEASURED_SOURCE_ID) continue;
    assert.ok(measuredRecords.get(cell).every(({ measuredDurationSeconds }) => measuredDurationSeconds > 0));
  }

  // 4. MOLIT 근거는 늘지 않고, 어떤 간선의 끝점도 MOLIT로 닫히지 않는다.
  const molitCells = [...cells.values()].filter(({ sourceId }) => sourceId === MOLIT_TRANSFER_SOURCE_ID);
  assert.equal(molitCells.length, 14, "부산 환승 간선 끝점 12칸은 부산 원천 레코드로 옮겨지고 나머지 MOLIT 칸만 남는다");
  assert.equal(molitCells.filter(({ stationId, lineId }) => endpoints.has(`${stationId}:${lineId}`)).length, 0);

  // 5. 끝점이 아닌 칸은 그대로다: 단일 노선 NOT_APPLICABLE 798, 서울 거리 원천 VERIFIED_PRESENT 160, 나머지 UNKNOWN.
  const tally = (predicate) => [...cells.values()].filter(predicate).length;
  assert.equal(tally(({ state }) => state === "NOT_APPLICABLE"), 798);
  assert.equal(tally(({ state, sourceId }) => state === "VERIFIED_PRESENT" && sourceId === SEOUL_TRANSFER_SOURCE_ID), 160);
  const unknown = [...cells.values()].filter(({ state }) => state === "UNKNOWN");
  assert.equal(unknown.length, 118 - 77);
  for (const row of unknown) {
    assert.equal(endpoints.has(`${row.stationId}:${row.lineId}`), false, "UNKNOWN 칸은 역내 환승 간선의 끝점이 아니다");
    assert.deepEqual([row.sourceId, row.evidenceKind, row.evidenceReason], [SEOUL_TRANSFER_SOURCE_ID, "PROVIDER_NO_DATA", "TRANSFER_DATA_NOT_PROVIDED"]);
  }
});

test("#876 끝점 근거 레코드는 route edge가 있고 그 방향을 실제로 뒷받침하는 원천의 레코드만 모은다", () => {
  const metric = (stationId, fromLineId, toLineId, extra = {}) => ({ stationId, fromLineId, toLineId, sourceRecordSha256: "a".repeat(64), ...extra });
  const measured = [
    metric("s1", "l1", "l2", { measuredDurationSeconds: 30 }),
    metric("s1", "l2", "l1", { measuredDurationSeconds: 0 }),
    metric("s2", "l1", "l3", { measuredDurationSeconds: 40 }),
  ];
  const busan = [metric("s3", "l4", "l5")];
  const officialByDirection = new Map([
    ["s1:l1->l2", { sourceId: MEASURED_SOURCE_ID }],
    ["s2:l1->l3", { sourceId: SEOUL_TRANSFER_SOURCE_ID }],
    ["s3:l4->l5", { sourceId: BUSAN_TRANSFER_SOURCE_ID }],
  ]);
  const records = officialTransferEndpointRecords({
    edgeDirections: new Set(["s1:l1->l2", "s2:l1->l3", "s3:l4->l5"]),
    officialByDirection,
    sources: [{ sourceId: MEASURED_SOURCE_ID, metrics: measured }, { sourceId: BUSAN_TRANSFER_SOURCE_ID, metrics: busan }],
  });
  assert.deepEqual([...records.keys()].sort(), ["s1\0l1", "s1\0l2", "s3\0l4", "s3\0l5"]);
  assert.deepEqual(records.get("s1\0l1"), { sourceId: MEASURED_SOURCE_ID, metrics: [measured[0]] }, "간선 없는 0초 방향은 빠진다");
  assert.deepEqual(records.get("s3\0l5"), { sourceId: BUSAN_TRANSFER_SOURCE_ID, metrics: busan });
  assert.equal(records.has("s2\0l1"), false, "다른 원천(서울 거리)이 뒷받침하는 방향은 실측 레코드로 닫지 않는다");

  assert.throws(() => officialTransferEndpointRecords({
    edgeDirections: new Set(["s1:l1->l2", "s1:l2->l3"]),
    officialByDirection: new Map([["s1:l1->l2", { sourceId: MEASURED_SOURCE_ID }], ["s1:l2->l3", { sourceId: BUSAN_TRANSFER_SOURCE_ID }]]),
    sources: [{ sourceId: MEASURED_SOURCE_ID, metrics: [metric("s1", "l1", "l2")] }, { sourceId: BUSAN_TRANSFER_SOURCE_ID, metrics: [metric("s1", "l2", "l3")] }],
  }), /claimed by two official transfer sources/u);
});

// #879 리뷰 F1: 후보 시계(evaluatedAt = publishedAt)는 후보가 인용하는 원문 OCI 객체의 저장 시각(receipt storedAt)보다 앞설 수 없다.
test("#879 F1 후보 시계가 인용 원문의 OCI 저장 시각보다 앞서면 후보 생성이 실패한다", () => {
  const stored = [{ sourceId: "a", storedAt: "2026-10-01T22:47:24.547Z" }, { sourceId: "b", storedAt: "2026-10-01T05:09:04.373Z" }];
  assert.doesNotThrow(() => assertCandidateClockAfterRawStorage({ evaluatedAt: "2026-10-01T22:47:24.547Z", stored }));
  assert.throws(() => assertCandidateClockAfterRawStorage({ evaluatedAt: "2026-10-01T22:47:00.000Z", stored }),
    /nationwide candidate clock precedes the raw object storage of a cited source: a/);
  assert.throws(() => assertCandidateClockAfterRawStorage({ evaluatedAt: "2026-10-01T22:47:30.000Z", stored: [{ sourceId: "c", storedAt: "not-a-time" }] }),
    /nationwide candidate cited raw object storedAt is invalid: c/);
});

test("#879 F1 실측 환승 원천은 원장 영수증 hash에 결속된 OCI 영수증의 storedAt 이후 시계에서만 쓴다", async () => {
  const read = (relative) => pinnedRead(relative);
  const readJson = async (relative) => JSON.parse(await read(relative));
  const [sourceInventory, sourceSnapshots, freshnessPolicy] = await Promise.all([
    readJson("tools/datapack/source-inventory.json"), readJson("tools/datapack/release/source-snapshots.json"), readJson("release/product-gates/datapack-freshness-sla.json"),
  ]);
  const row = sourceSnapshots.filter(({ sourceId }) => sourceId === MEASURED_SOURCE_ID).at(-1);
  const receipt = JSON.parse(await read(`tools/datapack/sources/${row.snapshotId}.receipt.json`));
  assert.equal(sha256(await read(`tools/datapack/sources/${row.snapshotId}.receipt.json`)), row.rawReceiptSha256);
  const resolved = await resolveSeoulMeasuredTransferMetrics({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: receipt.storedAt, read });
  assert.equal(resolved.receipt.storedAt, receipt.storedAt);
  await assert.rejects(resolveSeoulMeasuredTransferMetrics({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: "2026-10-01T22:47:00.000Z", read }),
    /nationwide candidate clock precedes the raw object storage of a cited source: seoul-metro-transfer-car-door-duration/);
  const tampered = async (relative) => (relative.endsWith(".receipt.json") ? Buffer.from((await read(relative)).toString("utf8").replace(receipt.storedAt, "2026-10-01T16:40:00.000Z")) : read(relative));
  await assert.rejects(resolveSeoulMeasuredTransferMetrics({ sourceInventory, sourceSnapshots, freshnessPolicy, evaluatedAt: receipt.storedAt, read: tampered }),
    /nationwide candidate Seoul measured transfer receipt does not match the ledger/);
  // #876: 끝점 TRANSFER 칸에 쓰는 라이선스 id는 inventory license 레코드 hash(fan-in licenseRecordSha256 기준)이고 admission과 같아야 한다.
  assert.equal(resolved.licenseRecordSha256, sha256(canonicalJson(sourceInventory.sources.find(({ id }) => id === MEASURED_SOURCE_ID).license)));
  const relicensed = structuredClone(sourceInventory);
  relicensed.sources.find(({ id }) => id === MEASURED_SOURCE_ID).license.attribution = "tampered";
  await assert.rejects(resolveSeoulMeasuredTransferMetrics({ sourceInventory: relicensed, sourceSnapshots, freshnessPolicy, evaluatedAt: receipt.storedAt, read }),
    /nationwide candidate Seoul measured transfer license evidence does not match the inventory license/);
  // 커밋된 후보는 인용 원문 저장 이후의 시계를 쓴다.
  const spec = await readJson("tools/datapack/release/candidate-build-spec.json");
  assert.ok(Date.parse(spec.publishedAt) >= Date.parse(receipt.storedAt), `${spec.publishedAt} < ${receipt.storedAt}`);
});

// #872 후속(#866 메인 결정 D1 선행): 역 밖 환승 링크는 링크 자체에 공식 VERIFIED 근거(원천·snapshot·레코드 hash·실측 거리·시간)가
// 있을 때만 route-edge 입력과 팩 환승 데이터에 들어간다. 근거가 없는 링크는 고정 거리·시간 없이 사유와 함께 제외 목록에 남는다.
function verifiedOutOfStationLink(overrides = {}) {
  return {
    id: "out-link-verified", fromStationId: "station-a", fromLineId: "line-1", toStationId: "station-b", toLineId: "line-2",
    durationSeconds: 300, distanceMeters: 250, bidirectional: false,
    sourceId: "official-out-of-station-source", sourceSnapshotId: "snapshot-1", providerRecordHash: "a".repeat(64),
    evidenceHash: "b".repeat(64), provenanceKind: "OFFICIAL_SOURCE", verificationStatus: "VERIFIED",
    ...overrides,
  };
}

const outOfStationEvidenceContext = {
  sourceInventory: { sources: [{ id: "official-out-of-station-source", productionUseAllowed: true }, { id: "blocked-source", productionUseAllowed: false }] },
  sourceSnapshots: [{ sourceId: "official-out-of-station-source", snapshotId: "snapshot-1" }, { sourceId: "blocked-source", snapshotId: "blocked-snapshot" }],
};

test("#883 F1 역 밖 환승 근거는 hash 형식·원천 inventory 허용·원장 snapshot에 결속될 때만 인정된다", () => {
  const valid = verifiedOutOfStationLink();
  const badHashes = [
    verifiedOutOfStationLink({ id: "bad-record-hash", providerRecordHash: "x" }),
    verifiedOutOfStationLink({ id: "bad-evidence-hash", evidenceHash: "B".repeat(64) }),
    verifiedOutOfStationLink({ id: "short-hash", providerRecordHash: "a".repeat(63) }),
  ];
  const unknownSource = verifiedOutOfStationLink({ id: "unknown-source", sourceId: "no-such-source" });
  const blockedSource = verifiedOutOfStationLink({ id: "blocked", sourceId: "blocked-source", sourceSnapshotId: "blocked-snapshot" });
  const unknownSnapshot = verifiedOutOfStationLink({ id: "unknown-snapshot", sourceSnapshotId: "no-such-snapshot" });
  const otherSourceSnapshot = verifiedOutOfStationLink({ id: "other-source-snapshot", sourceSnapshotId: "blocked-snapshot" });
  const { admitted, excluded } = admitOutOfStationTransferLinks(
    [valid, ...badHashes, unknownSource, blockedSource, unknownSnapshot, otherSourceSnapshot], outOfStationEvidenceContext);
  assert.deepEqual(admitted, [valid]);
  assert.deepEqual(excluded.map(({ id, reason }) => [id, reason]), [
    ...badHashes.map(({ id }) => [id, "NO_OFFICIAL_VERIFIED_EVIDENCE"]),
    ["unknown-source", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["blocked", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["unknown-snapshot", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["other-source-snapshot", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
  ]);
});

test("#883 F2 팩에 실리는 승인된 역 밖 환승 링크는 출처 필드를 보존하고 접근성 필드만 UNKNOWN으로 둔다", () => {
  const verified = verifiedOutOfStationLink({ lastVerifiedAt: "2026-10-01T00:00:00Z", lastFieldVerifiedAt: "2026-10-01T00:00:00Z", accessibilityStatus: "ACCESSIBLE", stairAccessState: "STEP_FREE" });
  const { admitted } = admitOutOfStationTransferLinks([verified], outOfStationEvidenceContext);
  const [packed] = packOutOfStationTransferLinks(admitted);
  for (const field of ["sourceId", "sourceSnapshotId", "providerRecordHash", "evidenceHash", "provenanceKind", "verificationStatus", "lastVerifiedAt", "lastFieldVerifiedAt", "durationSeconds", "distanceMeters"]) {
    assert.equal(packed[field], verified[field], `${field} 보존`);
  }
  for (const field of ["accessibilityStatus", "stairAccessState", "curbCutStatus", "sidewalkStatus", "crossingRisk", "coveredRoute"]) {
    assert.equal(packed[field], "UNKNOWN", `${field} UNKNOWN`);
  }
});

test("#872 역 밖 환승은 링크 자체의 공식 VERIFIED 근거가 있을 때만 남고, 나머지는 사유와 함께 제외된다", () => {
  const verified = verifiedOutOfStationLink();
  const unverified = { id: "out-link-unverified", fromStationId: "station-c", fromLineId: "line-1", toStationId: "station-d", toLineId: "line-3", bidirectional: true, provenanceKind: "UNVERIFIED", verificationStatus: "UNVERIFIED" };
  const noSource = verifiedOutOfStationLink({ id: "out-link-no-source", sourceId: "" });
  const noHash = verifiedOutOfStationLink({ id: "out-link-no-hash", providerRecordHash: "" });
  const derived = verifiedOutOfStationLink({ id: "out-link-derived", provenanceKind: "DERIVED_RECIPROCAL" });
  const zeroDistance = verifiedOutOfStationLink({ id: "out-link-zero-distance", distanceMeters: 0 });
  const zeroDuration = verifiedOutOfStationLink({ id: "out-link-zero-duration", durationSeconds: 0 });

  const { admitted, excluded } = admitOutOfStationTransferLinks([verified, unverified, noSource, noHash, derived, zeroDistance, zeroDuration], outOfStationEvidenceContext);

  assert.deepEqual(admitted, [verified], "공식 VERIFIED 근거와 실측 거리·시간이 있는 링크는 그대로 남는다");
  assert.deepEqual(excluded.map(({ id, reason }) => [id, reason]), [
    ["out-link-unverified", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["out-link-no-source", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["out-link-no-hash", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["out-link-derived", "NO_OFFICIAL_VERIFIED_EVIDENCE"],
    ["out-link-zero-distance", "NO_OFFICIAL_MEASUREMENT"],
    ["out-link-zero-duration", "NO_OFFICIAL_MEASUREMENT"],
  ]);
  assert.deepEqual(excluded[0], {
    id: "out-link-unverified", fromStationId: "station-c", fromLineId: "line-1", toStationId: "station-d", toLineId: "line-3",
    bidirectional: true, reason: "NO_OFFICIAL_VERIFIED_EVIDENCE",
  }, "제외 목록은 끝점과 사유만 남기고 거리·시간 값을 싣지 않는다");
});

test("#872 전국 후보는 미검증 역 밖 환승을 route-edge 입력·팩에서 빼고, 제외 사유 목록을 돌려주며, 고정 거리·시간을 남기지 않는다", async () => {
  const result = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead,
    requestedBy: "data-operator-lead",
    approvedBy: "data-release-authority",
    releaseSequence: 122,
    writeFiles: false,
  });

  assert.deepEqual(result.routeInput.routeEdges.filter(({ edgeType }) => edgeType === "OUT_OF_STATION_TRANSFER"), []);
  assert.deepEqual(result.finalPack.outOfStationTransferLinks, []);
  assert.equal(result.finalPack.networkEdges.some(({ edgeType }) => edgeType === "OUT_OF_STATION_TRANSFER"), false);
  assert.equal(result.finalPack.minimumTableRows.out_of_station_transfer_links, 0);

  const expectedExcluded = [
    "out-link-sinchon-2-to-gj", "out-link-sinchon-gj-to-2", "out-link-seongnam-7-incheon2",
    "out-link-dongnae-1-to-dh", "out-link-dongnae-dh-to-1", "out-link-bujeon-1-to-dh",
    "out-link-daegu-cheongna-to-banwoldang", "out-link-daegu-banwoldang-to-cheongna",
    "out-link-daejeon-seodaejeon-to-oryong", "out-link-daejeon-oryong-to-seodaejeon",
    "out-link-gwangju-songjeong-dosan",
  ];
  assert.deepEqual(result.excludedOutOfStationTransferLinks.map(({ id }) => id), expectedExcluded);
  // 양방향 3개를 펼치면 제외된 방향은 14개다.
  assert.equal(result.excludedOutOfStationTransferLinks.reduce((sum, { bidirectional }) => sum + (bidirectional ? 2 : 1), 0), 14);
  for (const link of result.excludedOutOfStationTransferLinks) {
    assert.equal(link.reason, "NO_OFFICIAL_VERIFIED_EVIDENCE", `${link.id} has no official evidence`);
    assert.equal(Object.hasOwn(link, "durationSeconds"), false, `${link.id} must not carry a fixed duration`);
    assert.equal(Object.hasOwn(link, "distanceMeters"), false, `${link.id} must not carry a fixed distance`);
  }

  // 제외된 역 밖 환승의 끝점 TRANSFER 칸은 환승 없음(NOT_APPLICABLE)으로 바꾸지 않는다. 근거가 없으므로 사용 불가로 드러난다.
  const transferCells = new Map(result.stationLineInput.evidenceRows
    .filter(({ domain }) => domain === "TRANSFER").map((row) => [`${row.stationId}:${row.lineId}`, row.state]));
  for (const link of result.excludedOutOfStationTransferLinks) {
    for (const node of [`${link.fromStationId}:${link.fromLineId}`, `${link.toStationId}:${link.toLineId}`]) {
      assert.notEqual(transferCells.get(node), "NOT_APPLICABLE", `${link.id} endpoint ${node} must stay unavailable, not NOT_APPLICABLE`);
    }
  }
});

test("지역 시설 종류 count는 원천이 공표한 값만 쓰고 미관측·미제공 종류를 0으로 만들지 않는다", () => {
  const busanRow = { wl_i: null, wl_o: null, el_i: 2, el_o: 8, es: 0 };
  assert.deepEqual(regionalFacilityTypeCounts("busan", busanRow).map(({ type, count }) => [type, count]), [
    ["ELEVATOR", 10], ["ESCALATOR", 0], ["WHEELCHAIR_LIFT", null],
  ]);
  assert.deepEqual(regionalFacilityTypeCounts("busan", { ...busanRow, wl_i: 0, wl_o: 1 })
    .find(({ type }) => type === "WHEELCHAIR_LIFT").count, 1);
  assert.deepEqual(regionalFacilityTypeCounts("daegu", { elevator: 4, escalator: 16, wheelchair_lift: 0 })
    .map(({ type, count }) => [type, count]), [["ELEVATOR", 4], ["ESCALATOR", 16], ["WHEELCHAIR_LIFT", 0]]);
  // 대전·광주 원천에는 휠체어리프트 열이 없다. 이전 수집기가 저장한 0도 관측값이 아니다.
  for (const region of ["daejeon", "gwangju"]) {
    for (const wheelchairLift of [0, null]) {
      assert.deepEqual(regionalFacilityTypeCounts(region, { elevator: 2, escalator: null, wheelchair_lift: wheelchairLift })
        .map(({ type, count }) => [type, count]), [["ELEVATOR", 2], ["ESCALATOR", null]], `${region}:${wheelchairLift}`);
    }
  }
});

test("부산 FACILITY 판정은 원문 빈 필드를 미관측으로 보고 0으로 단정하지 않는다", () => {
  assert.equal(busanFacilityState({ wl_i: null, wl_o: null, el_i: 0, el_o: 0, es: 0 }), "UNKNOWN");
  assert.equal(busanFacilityState({ wl_i: 0, wl_o: 0, el_i: 0, el_o: 0, es: 0 }), "VERIFIED_ABSENT");
  assert.equal(busanFacilityState({ wl_i: null, wl_o: null, el_i: 2, el_o: 0, es: 0 }), "VERIFIED_PRESENT");
});

const KRIC_STANDARD = "kric-station-convenience-standard";
const isKricStandard = ({ sourceId }) => sourceId === KRIC_STANDARD;
const kricStandardFacilityId = (stationId, type, row) =>
  `facility-${stationId}-${type.toLowerCase()}-kric-standard-${sha256(JSON.stringify(row)).slice(0, 16)}`;

function kricStandardFixture() {
  const ev1 = { dtlLoc: "1번출구", grndDvCd: "1", gubun: "EV", imgPath: null, mlFmlDvCd: null, stinFlor: 1, trfcWeakDvCd: null };
  const ev2 = { ...ev1, dtlLoc: "대합실", grndDvCd: "2" };
  const lift = { ...ev1, dtlLoc: "환승통로", gubun: "WCLF" };
  const toilet = { ...ev1, dtlLoc: "화장실", gubun: "TOLT" };
  const query = (stationId, stinCd, rows, overrides = {}) => ({
    stationId, lineId: "line-1", railOprIsttCd: "S1", lnCd: "1", stinCd,
    providerResultCode: "00", status: "PRESENT", terminalPolicy: null, providerRecordHash: sha256(JSON.stringify(rows)), rows, ...overrides,
  });
  const snapshot = {
    sourceId: KRIC_STANDARD, snapshotId: "kric-new", observedAt: "2026-10-22T20:20:09.207Z", capturedAt: "2026-10-22T20:20:09.207Z",
    queries: [
      query("station-a", "101", [ev1, ev2, ev2, toilet]),
      query("station-b", "102", [lift]),
      query("station-t", "103", [], { providerResultCode: "03", status: "UNVERIFIED_EVIDENCE_BLOCKED", providerRecordHash: null }),
    ],
  };
  const baseKric = {
    id: kricStandardFacilityId("station-a", "ELEVATOR", ev1), stationId: "station-a", lineId: "line-1", type: "ELEVATOR",
    sourceId: KRIC_STANDARD, sourceSnapshotId: "kric-old",
  };
  const otherSource = { id: "facility-incheon-1", stationId: "station-i", lineId: "line-i", type: "ELEVATOR", sourceId: "incheon-transit-accessibility" };
  const pack = {
    stations: [["station-a", "가"], ["station-b", "나"], ["station-t", "다"], ["station-i", "라"]].map(([id, nameKo]) => ({ id, nameKo })),
    stationLines: [...["station-a", "station-b", "station-t"].map((stationId) => ({ stationId, lineId: "line-1" })), { stationId: "station-i", lineId: "line-i" }],
    facilities: [baseKric, otherSource],
    stationFacilityEvidence: [
      { stationId: "station-a", lineId: "line-1", facilityType: "ESCALATOR", evidenceKind: "NOT_EXISTS", sourceId: KRIC_STANDARD, sourceSnapshotId: "kric-old" },
      { stationId: "station-i", lineId: "line-i", facilityType: "ELEVATOR", evidenceKind: "EXISTS", sourceId: "incheon-transit-accessibility" },
    ],
  };
  return { snapshot, pack, rows: { ev1, ev2, lift }, otherSource, baseKric };
}

test("#3036 수도권 KRIC 조회마다 승강기·휠체어리프트를 팩 시설로 싣고 기반 팩의 KRIC 행은 head snapshot 행으로 바뀐다", () => {
  const { snapshot, pack, rows, otherSource, baseKric } = kricStandardFixture();
  const result = withCapitalKricFacilities({ pack, snapshot });

  const kricFacilities = result.facilities.filter(isKricStandard);
  assert.deepEqual(kricFacilities.map(({ id }) => id).sort(), [
    kricStandardFacilityId("station-a", "ELEVATOR", rows.ev1),
    kricStandardFacilityId("station-a", "ELEVATOR", rows.ev2),
    kricStandardFacilityId("station-b", "WHEELCHAIR_LIFT", rows.lift),
  ].sort());
  assert.equal(kricFacilities.filter(({ id }) => id === baseKric.id).length, 1, "기반 팩과 같은 id는 한 번만 남는다");
  assert.deepEqual([...new Set(kricFacilities.map(({ sourceSnapshotId }) => sourceSnapshotId))], ["kric-new"]);
  for (const facility of kricFacilities) {
    assert.deepEqual(
      [facility.installationStatus, facility.operationalStatus, facility.status, facility.exitId, facility.verifiedAt],
      ["INSTALLED", "UNKNOWN", "UNKNOWN", null, snapshot.observedAt],
    );
  }
  assert.deepEqual(result.facilities.filter((row) => !isKricStandard(row)), [otherSource]);

  const kricEvidence = result.stationFacilityEvidence.filter(isKricStandard);
  assert.deepEqual(kricEvidence.map(({ stationId, facilityType, evidenceKind }) => `${stationId}|${facilityType}|${evidenceKind}`).sort(), [
    "station-a|ELEVATOR|EXISTS",
    "station-a|ESCALATOR|UNKNOWN",
    "station-a|WHEELCHAIR_LIFT|NOT_EXISTS",
    "station-b|ELEVATOR|NOT_EXISTS",
    "station-b|ESCALATOR|UNKNOWN",
    "station-b|WHEELCHAIR_LIFT|EXISTS",
  ]);
  for (const unknown of kricEvidence.filter(({ evidenceKind }) => evidenceKind === "UNKNOWN")) {
    assert.deepEqual(
      [unknown.installationStatus, unknown.operationalStatus, unknown.statusMeaning, unknown.confidence, unknown.strictRouteEligible],
      ["UNKNOWN", "UNKNOWN", "SOURCE_DOES_NOT_COVER_TYPE", 0, false],
    );
  }
  for (const evidence of kricEvidence.filter(({ evidenceKind }) => evidenceKind === "EXISTS")) {
    const twins = kricFacilities.filter((facility) => facility.stationId === evidence.stationId && facility.lineId === evidence.lineId
      && facility.type === evidence.facilityType && facility.providerRecordHash === evidence.providerRecordHash);
    assert.equal(twins.length, 1, `${evidence.stationId} ${evidence.facilityType} 존재 증거는 같은 팩의 시설 행 하나를 가리킨다`);
  }
  for (const absence of kricEvidence.filter(({ evidenceKind }) => evidenceKind === "NOT_EXISTS")) {
    assert.deepEqual(
      [absence.installationStatus, absence.operationalStatus, absence.statusMeaning, absence.strictRouteEligible, absence.strictRouteEligibleReason],
      ["NOT_INSTALLED", "NOT_APPLICABLE", "EXHAUSTIVE_LIST_ABSENCE", false, "FACILITY_NOT_INSTALLED"],
    );
  }
  assert.equal(result.stationFacilityEvidence.some((row) => row.stationId === "station-t"), false, "결과 03 조회는 부재를 만들지 않는다");
  assert.deepEqual(result.stationFacilityEvidence.filter((row) => !isKricStandard(row)), [pack.stationFacilityEvidence[1]]);
});

test("#3036 팩 역-노선에 없는 KRIC 조회와 terminal 정책 밖 결과 03은 조용히 버리지 않고 실패한다", () => {
  const { snapshot, pack } = kricStandardFixture();
  const unmapped = (stationId, stinCd) => ({ ...snapshot.queries[1], stationId, stinCd });
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: { ...snapshot, queries: [...snapshot.queries, unmapped("station-x", "901"), unmapped("station-y", "902")] } }),
    /KRIC facility station-line missing: 2 queries \(S1\/1\/901 station-x:line-1, S1\/1\/902 station-y:line-1\)/,
  );
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: { ...snapshot, queries: [{ ...snapshot.queries[1], providerResultCode: "03", rows: [] }] } }),
    /KRIC provider result is not 00: 03/,
  );
});

test("#3036 같은 원문 행이 한 역의 두 노선 조회에 실려 시설 id가 겹치면 합치지 않고 실패한다", () => {
  const { snapshot, pack, rows } = kricStandardFixture();
  const lineTwo = { ...snapshot.queries[0], lineId: "line-2", lnCd: "2", stinCd: "201", rows: [rows.ev1] };
  const twoLinePack = { ...pack, stationLines: [...pack.stationLines, { stationId: "station-a", lineId: "line-2" }] };
  assert.throws(
    () => withCapitalKricFacilities({ pack: twoLinePack, snapshot: { ...snapshot, queries: [...snapshot.queries, lineTwo] } }),
    new RegExp(`facility identity collision: ${kricStandardFacilityId("station-a", "ELEVATOR", rows.ev1)}`),
  );
});

test("#3036 실제 snapshot의 환승역 고정 사례는 다른 노선 조회에 실린 유형을 UNKNOWN으로 남긴다", async () => {
  const { snapshot, pack, stationId, lineId } = await pinnedCapitalKricInputs();
  const result = withCapitalKricFacilities({ pack, snapshot });
  const cheonggu = stationId("청구");
  const sindang = stationId("신당");
  assert.deepEqual(kricEvidenceState(result, cheonggu, lineId("수도권 5호선"), "ELEVATOR"), ["UNKNOWN", "LISTED_ON_OTHER_LINE_QUERY"]);
  assert.deepEqual(kricEvidenceState(result, cheonggu, lineId("수도권 6호선"), "ELEVATOR"), ["EXISTS", "STATIC_LOCATION"]);
  assert.deepEqual(kricEvidenceState(result, cheonggu, lineId("수도권 5호선"), "WHEELCHAIR_LIFT"), ["NOT_EXISTS", "EXHAUSTIVE_LIST_ABSENCE"]);
  assert.deepEqual(kricEvidenceState(result, sindang, lineId("수도권 2호선"), "WHEELCHAIR_LIFT"), ["UNKNOWN", "LISTED_ON_OTHER_LINE_QUERY"]);
  assert.deepEqual(kricEvidenceState(result, sindang, lineId("수도권 6호선"), "WHEELCHAIR_LIFT"), ["EXISTS", "STATIC_LOCATION"]);
});

test("#3036 후보가 고정한 KRIC snapshot의 결과 00 조회 254개(수도권 212 + 대전·광주 42, 시설 보유 201역)가 모두 팩 시설·상태 증거가 되고 에스컬레이터 부재는 없다", async () => {
  const { snapshot, pack, stationId } = await pinnedCapitalKricInputs();
  const result = withCapitalKricFacilities({ pack, snapshot });
  const isRegionalQuery = ({ railOprIsttCd }) => railOprIsttCd === "DJ" || railOprIsttCd === "GJ";
  const present = snapshot.queries.filter(({ providerResultCode }) => providerResultCode === "00");
  const capitalPresent = present.filter((query) => !isRegionalQuery(query));
  const regionalPresent = present.filter(isRegionalQuery);
  const routeRows = (query) => [...new Set(query.rows
    .filter(({ gubun }) => isRegionalQuery(query) ? gubun === "WCLF" : (gubun === "EV" || gubun === "WCLF"))
    .map((row) => JSON.stringify(row)))];
  const kricFacilities = result.facilities.filter(isKricStandard);
  const kricEvidence = result.stationFacilityEvidence.filter(isKricStandard);

  assert.equal(present.length, 254);
  assert.equal(capitalPresent.length, 212);
  assert.equal(regionalPresent.length, 42);
  assert.equal(new Set(kricFacilities.map(({ stationId }) => stationId)).size, 201);
  assert.equal(kricFacilities.length, present.reduce((sum, query) => sum + routeRows(query).length, 0));
  assert.deepEqual(
    new Set(kricFacilities.map(({ stationId, lineId }) => `${stationId}|${lineId}`)),
    new Set(present.filter((query) => routeRows(query).length > 0).map(({ stationId, lineId }) => `${stationId}|${lineId}`)),
  );
  assert.equal(new Set(kricFacilities.map(({ id }) => id)).size, kricFacilities.length);
  for (const base of pack.facilities.filter(isKricStandard)) {
    assert.equal(kricFacilities.filter(({ id }) => id === base.id).length, 1, `${base.id} 기반 팩 행은 한 번만 남는다`);
  }
  const evidenceKey = ({ stationId, lineId, facilityType }) => `${stationId}|${lineId}|${facilityType}`;
  assert.equal(new Set(kricEvidence.map(evidenceKey)).size, kricEvidence.length, "(역, 노선, 유형)마다 증거는 하나다");
  assert.equal(
    kricEvidence.length,
    capitalPresent.length * 3 + regionalPresent.length,
    "수도권 결과 00 조회마다 세 칸, 대전·광주 결과 00 조회마다 휠체어리프트 한 칸을 채운다",
  );
  assert.deepEqual(new Set(kricEvidence.filter(({ facilityType }) => facilityType === "ESCALATOR").map(({ evidenceKind }) => evidenceKind)), new Set(["UNKNOWN"]));
  const terminal = snapshot.queries.filter(({ providerResultCode }) => providerResultCode === "03");
  assert.equal(terminal.length, 1);
  assert.deepEqual([...kricFacilities, ...kricEvidence].filter(({ stationId, lineId }) => stationId === terminal[0].stationId
    && lineId === terminal[0].lineId), [], "결과 03 역-노선은 시설도 부재도 만들지 않는다");
  const listedAtStation = (stationId, type) => snapshot.queries.some((query) => query.stationId === stationId
    && query.rows.some(({ gubun }) => gubun === (type === "ELEVATOR" ? "EV" : "WCLF")));
  assert.deepEqual(kricEvidence.filter(({ evidenceKind, stationId, facilityType }) => evidenceKind === "NOT_EXISTS"
    && listedAtStation(stationId, facilityType)).map(({ stationId, lineId, facilityType }) => `${stationId}|${lineId}|${facilityType}`), []);
  for (const name of ["서울역", "강남"]) {
    assert.ok(kricFacilities.some((facility) => facility.stationId === stationId(name) && facility.type === "ELEVATOR"), `${name} 엘리베이터`);
  }
});

async function pinnedCapitalKricInputs() {
  const fanIn = await candidatePinnedJson(pinnedRead, "tools/datapack/release/current-five-region-source-fan-in.json");
  const head = fanIn.selectedSources.find(({ sourceId }) => sourceId === KRIC_STANDARD).snapshotId;
  const [snapshot, baseFixture] = await Promise.all([
    candidatePinnedJson(pinnedRead, `tools/datapack/sources/${head}.json`),
    candidatePinnedJson(pinnedRead, "tools/datapack/release/capital-production-canonical-pack.json"),
  ]);
  const pack = baseFixture.packs[0];
  const stationId = (nameKo) => pack.stations.find((station) => station.nameKo === nameKo).id;
  const lineId = (nameKo) => pack.lines.find((line) => line.nameKo === nameKo).id;
  return { snapshot, pack, stationId, lineId };
}

function kricEvidenceState(result, stationId, lineId, facilityType) {
  const rows = result.stationFacilityEvidence.filter((row) => isKricStandard(row)
    && row.stationId === stationId && row.lineId === lineId && row.facilityType === facilityType);
  assert.equal(rows.length, 1, `${stationId}|${lineId}|${facilityType} 증거는 하나다`);
  return [rows[0].evidenceKind, rows[0].statusMeaning];
}

test("#3036 같은 역의 팩 역-노선 중 결과 00으로 조회되지 않은 것이 있으면 목록에 없는 유형도 부재가 아니라 UNKNOWN이다", async () => {
  const { snapshot, pack, stationId, lineId } = await pinnedCapitalKricInputs();
  const result = withCapitalKricFacilities({ pack, snapshot });
  const seoulStation = stationId("서울역");
  assert.deepEqual(
    pack.stationLines.filter((line) => line.stationId === seoulStation).map((line) => line.lineId).sort(),
    ["수도권 1호선", "수도권 4호선", "수도권 GTX-A", "수도권 경의중앙", "수도권 공항"].map(lineId).sort(),
  );
  assert.deepEqual(snapshot.queries.filter((query) => query.stationId === seoulStation).map((query) => query.lineId), [lineId("수도권 4호선")]);
  assert.deepEqual(kricEvidenceState(result, seoulStation, lineId("수도권 4호선"), "WHEELCHAIR_LIFT"), ["UNKNOWN", "STATION_LINE_NOT_QUERIED"]);
  assert.deepEqual(kricEvidenceState(result, seoulStation, lineId("수도권 4호선"), "ELEVATOR"), ["EXISTS", "STATIC_LOCATION"]);
  assert.deepEqual(kricEvidenceState(result, stationId("사당"), lineId("수도권 4호선"), "WHEELCHAIR_LIFT"), ["NOT_EXISTS", "EXHAUSTIVE_LIST_ABSENCE"]);
});

test("#3036 까치산 2호선 조회가 결과 03이면 5호선 조회에 없는 유형은 부재가 아니라 UNKNOWN이다", async () => {
  const { snapshot, pack, stationId, lineId } = await pinnedCapitalKricInputs();
  const kkachisan = stationId("까치산");
  const line5 = lineId("수도권 5호선");
  const queries = snapshot.queries.filter((query) => query.stationId === kkachisan);
  assert.deepEqual(queries.map(({ lineId: queried, providerResultCode }) => [queried, providerResultCode]).sort(), [
    [line5, "00"], [lineId("수도권 2호선"), "03"],
  ].sort());
  assert.deepEqual(kricEvidenceState(withCapitalKricFacilities({ pack, snapshot }), kkachisan, line5, "WHEELCHAIR_LIFT"), ["EXISTS", "STATIC_LOCATION"]);

  const withoutLift = {
    ...snapshot,
    queries: snapshot.queries.map((query) => (query.stationId === kkachisan && query.lineId === line5
      ? { ...query, rows: query.rows.filter(({ gubun }) => gubun !== "WCLF") }
      : query)),
  };
  assert.deepEqual(
    kricEvidenceState(withCapitalKricFacilities({ pack, snapshot: withoutLift }), kkachisan, line5, "WHEELCHAIR_LIFT"),
    ["UNKNOWN", "STATION_LINE_NOT_QUERIED"],
  );
});

const KRIC_PACK_EVIDENCE_TYPES = Object.freeze({ ELEVATOR: "EV", ESCALATOR: "ES", WHEELCHAIR_LIFT: "WCLF" });

// 수집기는 결과 03이 없는 snapshot에 조회별 providerResultCode를 쓰지 않는다. 실제 snapshot에서 결과 03 조회를 빼고 조회별 코드를 지운 같은 모양이다.
function nonMixedKricSnapshot(snapshot) {
  const queries = snapshot.queries.filter(({ providerResultCode }) => providerResultCode !== "03")
    .map(({ providerResultCode: _providerResultCode, ...query }) => query);
  return { ...snapshot, providerResultCode: "00", queries };
}

const kricStateCounts = (result) => {
  const counts = {};
  for (const { evidenceKind, statusMeaning } of result.stationFacilityEvidence.filter(isKricStandard)) {
    counts[`${evidenceKind}:${statusMeaning}`] = (counts[`${evidenceKind}:${statusMeaning}`] ?? 0) + 1;
  }
  return counts;
};

test("#3036 결과 03이 없어 조회별 코드를 쓰지 않는 snapshot도 같은 조회를 결과 00으로 읽어 부재·UNKNOWN 분포가 혼합 snapshot과 같다", async () => {
  const { snapshot, pack } = await pinnedCapitalKricInputs();
  const variant = nonMixedKricSnapshot(snapshot);
  assert.equal(variant.queries.some((query) => "providerResultCode" in query), false);
  const distribution = {
    "EXISTS:STATIC_LOCATION": 228,
    "UNKNOWN:SOURCE_DOES_NOT_COVER_TYPE": 212,
    "UNKNOWN:STATION_LINE_NOT_QUERIED": 54,
    "NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE": 181,
    "UNKNOWN:LISTED_ON_OTHER_LINE_QUERY": 3,
  };

  assert.deepEqual(kricStateCounts(withCapitalKricFacilities({ pack, snapshot })), distribution);
  assert.deepEqual(kricStateCounts(withCapitalKricFacilities({ pack, snapshot: variant })), distribution);
});

test("#3036 혼합 snapshot에서 조회별 결과 코드가 빠진 조회는 조회된 것으로 치지 않고 시설 증거를 만들지 않고 실패한다", async () => {
  const { snapshot, pack } = await pinnedCapitalKricInputs();
  const capitalQueries = snapshot.queries.filter(({ providerResultCode, railOprIsttCd }) => (
    providerResultCode === "00" && railOprIsttCd !== "DJ" && railOprIsttCd !== "GJ"
  ));
  const [first] = capitalQueries;
  const rest = snapshot.queries.filter((query) => query !== first);
  const { providerResultCode: _removed, ...codeless } = first;
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: { ...snapshot, queries: [codeless, ...rest] } }),
    /KRIC provider result is not 00: <missing>/,
  );
});

// 구현(lib)을 거치지 않고 원문 행에서 직접 쓴 규칙이다. 결과 03이 아닌 조회가 조회된 것이다(혼합 snapshot의 00, 조회별 코드가 없는 snapshot의 모든 조회).
// 승강기·휠체어리프트는 목록에 없을 때, 그 역의 팩 역-노선이 모두 조회됐고 어느 조회에도 없어야 부재다(대전·광주는 휠체어리프트 칸만 생성).
function assertKricEvidenceMatchesRawRules({ snapshot, pack }) {
  const result = withCapitalKricFacilities({ pack, snapshot });
  const isRegionalQuery = ({ railOprIsttCd }) => railOprIsttCd === "DJ" || railOprIsttCd === "GJ";
  const queried = snapshot.queries.filter((query) => query.providerResultCode !== "03");
  const queriedLinesAt = (stationId) => new Set(queried.filter((query) => query.stationId === stationId).map((query) => query.lineId));
  const listedAt = (stationId, code) => queried.some((query) => query.stationId === stationId && query.rows.some((row) => row.gubun === code));
  const expectedState = (query, facilityType) => {
    const code = KRIC_PACK_EVIDENCE_TYPES[facilityType];
    if (query.rows.some((row) => row.gubun === code)) return "EXISTS:STATIC_LOCATION";
    if (facilityType === "ESCALATOR") return "UNKNOWN:SOURCE_DOES_NOT_COVER_TYPE";
    if (listedAt(query.stationId, code)) return "UNKNOWN:LISTED_ON_OTHER_LINE_QUERY";
    if (isRegionalQuery(query)) return "NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE";
    const everyStationLineQueried = pack.stationLines.filter((line) => line.stationId === query.stationId)
      .every((line) => queriedLinesAt(query.stationId).has(line.lineId));
    return everyStationLineQueried ? "NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE" : "UNKNOWN:STATION_LINE_NOT_QUERIED";
  };
  const actual = new Map(result.stationFacilityEvidence.filter(isKricStandard)
    .map((row) => [`${row.stationId}|${row.lineId}|${row.facilityType}`, `${row.evidenceKind}:${row.statusMeaning}`]));
  const expected = new Map(queried.flatMap((query) => (
    isRegionalQuery(query) ? ["WHEELCHAIR_LIFT"] : Object.keys(KRIC_PACK_EVIDENCE_TYPES)
  ).map((facilityType) => [`${query.stationId}|${query.lineId}|${facilityType}`, expectedState(query, facilityType)])));

  assert.equal(expected.size, 678);
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

test("#3036 실제 snapshot의 678개 KRIC 증거는 원문 행에서 직접 쓴 규칙의 상태·의미와 모두 같다", async () => {
  assertKricEvidenceMatchesRawRules(await pinnedCapitalKricInputs());
});

test("#3036 조회별 코드를 쓰지 않는 snapshot 모양의 678개 KRIC 증거도 같은 원문 규칙과 모두 같다", async () => {
  const { snapshot, pack } = await pinnedCapitalKricInputs();
  assertKricEvidenceMatchesRawRules({ snapshot: nonMixedKricSnapshot(snapshot), pack });
});

// #3036 QA 승인 2026-10-23: 에스컬레이터 증거는 stationEscalator snapshot에서 온다. 표준 원천이 남긴 "원천 밖 유형" UNKNOWN 칸은
// 같은 역-노선을 결과 00으로 조회한 에스컬레이터 증거로 바뀌고, 결과 03·조회 누락 역-노선은 표준의 UNKNOWN 그대로다.
const KRIC_ESCALATOR = "kric-station-escalator-detailed";
const isKricEscalator = ({ sourceId }) => sourceId === KRIC_ESCALATOR;
const ESCALATOR_FIELDS = ["dtlLoc", "exitNo", "grndDvNmFr", "grndDvNmTo", "lnCd", "railOprIsttCd", "runStinFlorFr", "runStinFlorTo", "stinCd", "updnDvNm"];
const escalatorRowFor = ({ railOprIsttCd, lnCd, stinCd }, dtlLoc) => ({
  ...Object.fromEntries(ESCALATOR_FIELDS.map((field) => [field, "1"])), dtlLoc, railOprIsttCd, lnCd, stinCd,
});

// 실제 수집기(가짜 fetch)로 만든 에스컬레이터 snapshot이다. respond(tuple)이 "03" 또는 행 목록을 돌려준다.
async function collectedEscalatorSnapshot(roster, respond) {
  const { snapshot } = await collectKricStandardAccessibilityObservation({
    sourceId: KRIC_ESCALATOR, roster, serviceKey: "fixture-only-key", now: new Date("2026-10-23T00:00:00.000Z"),
    fetchImpl: async (url) => {
      const tuple = Object.fromEntries(["railOprIsttCd", "lnCd", "stinCd"].map((field) => [field, url.searchParams.get(field)]));
      const answer = respond(tuple);
      const payload = answer === "03" ? { header: { resultCode: "03" }, body: [] } : { header: { resultCode: "00" }, body: answer };
      return { ok: true, status: 200, json: async () => payload };
    },
  });
  return snapshot;
}

const escalatorRosterFor = (queries) => queries.map(({ stationId, lineId, railOprIsttCd, lnCd, stinCd }) => ({
  stationId, lineId, railOprIsttCd, lnCd, stinCd, canonicalMappings: [{ artifactId: "bundled-capital", stationId, lineId }],
}));

test("#3036 에스컬레이터 snapshot은 결과 00 역-노선의 원천 밖 UNKNOWN 칸을 존재·부재 증거로 바꾸고 결과 03 역-노선은 그대로 둔다", async () => {
  const { snapshot, pack, rows } = kricStandardFixture();
  const standard = withCapitalKricFacilities({ pack, snapshot });
  const escalator = await collectedEscalatorSnapshot(escalatorRosterFor(snapshot.queries), (tuple) => ({
    101: [escalatorRowFor(tuple, "1번 출구")], 102: "03", 103: [],
  })[tuple.stinCd]);
  const result = withCapitalKricFacilities({ pack: { ...pack, ...standard }, snapshot: escalator });

  const escalatorFacilities = result.facilities.filter(isKricEscalator);
  assert.deepEqual(escalatorFacilities.map(({ id, stationId, type, sourceSnapshotId, installationStatus }) => [id, stationId, type, sourceSnapshotId, installationStatus]), [[
    `facility-station-a-escalator-kric-escalator-${sha256(JSON.stringify(escalator.queries[0].rows[0])).slice(0, 16)}`,
    "station-a", "ESCALATOR", escalator.snapshotId, "INSTALLED",
  ]]);
  const cellStates = (rows) => rows.map((row) => `${row.stationId}|${row.facilityType}|${row.sourceId}:${row.evidenceKind}:${row.statusMeaning}`).sort();
  const expectedCells = [
    `station-a|ELEVATOR|${KRIC_STANDARD}:EXISTS:STATIC_LOCATION`,
    `station-a|ESCALATOR|${KRIC_ESCALATOR}:EXISTS:STATIC_LOCATION`,
    `station-a|WHEELCHAIR_LIFT|${KRIC_STANDARD}:NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE`,
    `station-b|ELEVATOR|${KRIC_STANDARD}:NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE`,
    `station-b|ESCALATOR|${KRIC_STANDARD}:UNKNOWN:SOURCE_DOES_NOT_COVER_TYPE`,
    `station-b|WHEELCHAIR_LIFT|${KRIC_STANDARD}:EXISTS:STATIC_LOCATION`,
    "station-i|ELEVATOR|incheon-transit-accessibility:EXISTS:undefined",
    `station-t|ESCALATOR|${KRIC_ESCALATOR}:NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE`,
  ];
  assert.deepEqual(cellStates(result.stationFacilityEvidence), expectedCells);
  const expectedFacilityIds = [
    escalatorFacilities[0].id, "facility-incheon-1",
    kricStandardFacilityId("station-a", "ELEVATOR", rows.ev1), kricStandardFacilityId("station-a", "ELEVATOR", rows.ev2),
    kricStandardFacilityId("station-b", "WHEELCHAIR_LIFT", rows.lift),
  ].sort();
  assert.deepEqual(result.facilities.map(({ id }) => id).sort(), expectedFacilityIds);
  const reapplied = withCapitalKricFacilities({ pack: { ...pack, ...result }, snapshot: escalator });
  assert.deepEqual(cellStates(reapplied.stationFacilityEvidence), expectedCells, "같은 snapshot을 다시 적용해도 칸은 같다");
  assert.deepEqual(reapplied.facilities.map(({ id }) => id).sort(), expectedFacilityIds);
});

test("#3036 에스컬레이터 증거가 원천 밖 UNKNOWN이 아닌 다른 원천 증거와 같은 칸에 오면 덮지 않고 실패한다", async () => {
  const { snapshot, pack } = kricStandardFixture();
  const standard = withCapitalKricFacilities({ pack, snapshot });
  const escalator = await collectedEscalatorSnapshot(escalatorRosterFor(snapshot.queries.slice(0, 1)), () => []);
  const occupied = (fields) => ({
    ...pack, ...standard,
    stationFacilityEvidence: standard.stationFacilityEvidence.map((row) => (row.stationId === "station-a" && row.facilityType === "ESCALATOR"
      ? { ...row, ...fields } : row)),
  });
  for (const fields of [
    { evidenceKind: "EXISTS", statusMeaning: "STATIC_LOCATION" },
    { evidenceKind: "UNKNOWN", statusMeaning: "STATION_LINE_NOT_QUERIED" },
    { evidenceKind: "NOT_EXISTS", statusMeaning: "SOURCE_DOES_NOT_COVER_TYPE" },
    { sourceId: "seoul-metro-accessibility", evidenceKind: "NOT_EXISTS", statusMeaning: "EXHAUSTIVE_LIST_ABSENCE" },
  ]) {
    assert.throws(() => withCapitalKricFacilities({ pack: occupied(fields), snapshot: escalator }),
      new RegExp(`facility evidence conflict: station-a:line-1:ESCALATOR \\(${fields.sourceId ?? KRIC_STANDARD} ${fields.evidenceKind}:${fields.statusMeaning}\\)`), JSON.stringify(fields));
  }
  assert.doesNotThrow(() => withCapitalKricFacilities({ pack: occupied({ sourceId: "seoul-metro-accessibility" }), snapshot: escalator }),
    "다른 원천이라도 원천 밖 UNKNOWN 칸이면 바꾼다");
});

// 구현(lib)을 거치지 않고 원문 행에서 직접 쓴 에스컬레이터 규칙이다. 결과 03이 아닌 조회가 조회된 것이다.
// 행이 있으면 존재, 같은 역 다른 노선 조회에 행이 있으면 UNKNOWN, 그 역의 팩 역-노선이 모두 조회됐으면 부재, 아니면 UNKNOWN이다.
function expectedEscalatorStates({ snapshot, pack }) {
  const queried = snapshot.queries.filter((query) => query.providerResultCode !== "03");
  const queriedLinesAt = (stationId) => new Set(queried.filter((query) => query.stationId === stationId).map((query) => query.lineId));
  const listedAt = (stationId) => queried.some((query) => query.stationId === stationId && query.rows.length > 0);
  const stateOf = (query) => {
    if (query.rows.length > 0) return "EXISTS:STATIC_LOCATION";
    if (listedAt(query.stationId)) return "UNKNOWN:LISTED_ON_OTHER_LINE_QUERY";
    const everyStationLineQueried = pack.stationLines.filter((line) => line.stationId === query.stationId)
      .every((line) => queriedLinesAt(query.stationId).has(line.lineId));
    return everyStationLineQueried ? "NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE" : "UNKNOWN:STATION_LINE_NOT_QUERIED";
  };
  return new Map(queried.map((query) => [`${query.stationId}|${query.lineId}`, stateOf(query)]));
}

// 고정 수도권 snapshot의 수도권 조회 tuple(213개, 환승역·형제 노선 포함; 대전·광주 지역 휠체어리프트 조회 제외)에 결정적 응답을 붙인 에스컬레이터 수집본이다.
// stinCd hash 첫 글자로 행 유무를 고르고 17번째 조회마다 결과 03을 돌려 네 상태와 결과 03을 모두 만든다.
const capitalEscalatorQueries = (queries) => queries.filter(({ railOprIsttCd }) => railOprIsttCd !== "DJ" && railOprIsttCd !== "GJ");
async function pinnedTopologyEscalatorInputs() {
  const { snapshot: standard, pack } = await pinnedCapitalKricInputs();
  const capitalQueries = capitalEscalatorQueries(standard.queries);
  const terminalKeys = new Set(capitalQueries.filter((_, index) => index % 17 === 0).map(({ railOprIsttCd, lnCd, stinCd }) => `${railOprIsttCd}/${lnCd}/${stinCd}`));
  const snapshot = await collectedEscalatorSnapshot(escalatorRosterFor(capitalQueries), (tuple) => {
    if (terminalKeys.has(`${tuple.railOprIsttCd}/${tuple.lnCd}/${tuple.stinCd}`)) return "03";
    return Number.parseInt(sha256(tuple.stinCd)[0], 16) < 8 ? [escalatorRowFor(tuple, "대합실"), escalatorRowFor(tuple, "승강장")] : [];
  });
  return { standard, capitalQueries, pack, snapshot };
}

test("#3036 고정 수도권 조회 tuple의 에스컬레이터 증거는 원문 행에서 직접 쓴 규칙과 모두 같다(혼합 snapshot)", async () => {
  const { standard, pack, snapshot } = await pinnedTopologyEscalatorInputs();
  const result = withCapitalKricFacilities({ pack: { ...pack, ...withCapitalKricFacilities({ pack, snapshot: standard }) }, snapshot });
  const expected = expectedEscalatorStates({ snapshot, pack });
  const actual = new Map(result.stationFacilityEvidence.filter(isKricEscalator)
    .map((row) => [`${row.stationId}|${row.lineId}`, `${row.evidenceKind}:${row.statusMeaning}`]));

  assert.equal(snapshot.providerResultCode, "MIXED");
  assert.deepEqual(new Set(expected.values()), new Set([
    "EXISTS:STATIC_LOCATION", "NOT_EXISTS:EXHAUSTIVE_LIST_ABSENCE", "UNKNOWN:LISTED_ON_OTHER_LINE_QUERY", "UNKNOWN:STATION_LINE_NOT_QUERIED",
  ]), "고정 topology가 네 상태를 모두 만든다");
  assert.deepEqual([...actual].sort(), [...expected].sort());
  const escalatorCells = result.stationFacilityEvidence.filter(({ facilityType }) => facilityType === "ESCALATOR");
  assert.equal(new Set(escalatorCells.map(({ stationId, lineId }) => `${stationId}|${lineId}`)).size, escalatorCells.length, "칸마다 증거는 하나다");
  for (const { stationId, lineId } of snapshot.queries.filter(({ providerResultCode }) => providerResultCode === "03")) {
    assert.equal(escalatorCells.filter((row) => row.stationId === stationId && row.lineId === lineId).every((row) => !isKricEscalator(row)), true,
      `${stationId}|${lineId} 결과 03은 에스컬레이터 원천 증거를 만들지 않는다`);
  }
});

test("#3036 결과 03이 없는 에스컬레이터 snapshot(조회별 코드 없음)도 원문 규칙과 모두 같다", async () => {
  const { standard, capitalQueries, pack } = await pinnedTopologyEscalatorInputs();
  const snapshot = await collectedEscalatorSnapshot(escalatorRosterFor(capitalQueries),
    (tuple) => (Number.parseInt(sha256(tuple.stinCd)[0], 16) < 8 ? [escalatorRowFor(tuple, "대합실")] : []));
  const result = withCapitalKricFacilities({ pack: { ...pack, ...withCapitalKricFacilities({ pack, snapshot: standard }) }, snapshot });
  const actual = new Map(result.stationFacilityEvidence.filter(isKricEscalator)
    .map((row) => [`${row.stationId}|${row.lineId}`, `${row.evidenceKind}:${row.statusMeaning}`]));

  assert.equal(snapshot.providerResultCode, "00");
  assert.equal(snapshot.queries.some((query) => "providerResultCode" in query), false);
  assert.equal(actual.size, capitalQueries.length);
  assert.deepEqual([...actual].sort(), [...expectedEscalatorStates({ snapshot, pack })].sort());
});

test("#3036 전국 후보 팩의 KRIC 시설·증거는 fan-in head snapshot 하나만 가리키고 에스컬레이터 부재를 싣지 않는다", async () => {
  const { finalPack } = await prepareNationwideCandidate({
    readRepositoryFile: pinnedRead, requestedBy: "data-operator-lead", approvedBy: "data-release-authority", releaseSequence: 122,
  });
  const fanIn = await candidatePinnedJson(pinnedRead, "tools/datapack/release/current-five-region-source-fan-in.json");
  const head = fanIn.selectedSources.find(({ sourceId }) => sourceId === KRIC_STANDARD).snapshotId;
  const kricRows = [...finalPack.facilities, ...finalPack.stationFacilityEvidence].filter(isKricStandard);
  assert.deepEqual([...new Set(kricRows.map(({ sourceSnapshotId }) => sourceSnapshotId))], [head]);
  assert.equal(new Set(finalPack.facilities.filter(isKricStandard).map(({ stationId }) => stationId)).size, 201);
  assert.deepEqual(finalPack.stationFacilityEvidence
    .filter((row) => isKricStandard(row) && row.facilityType === "ESCALATOR" && row.evidenceKind !== "UNKNOWN"), []);
  const ids = finalPack.facilities.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
});

// #3036: 에스컬레이터 원천은 fan-in 밖(requiredForProductionPack=false, #876 실측 환승 원천과 같은 방식)이다.
// 후보는 inventory 증거가 원장 head와 같고 snapshot 바이트·원장 영수증·신선도·약관이 결속될 때만 고른다.
// 첫 등록 전(inventory 항목이 없거나 증거가 없음)에는 고르지 않고, 그때 원장 행이 있으면 실패한다.
const ESCALATOR_LICENSE_URL = "https://www.data.go.kr/data/15041683/openapi.do";
const ESCALATOR_STORED_AT = "2026-10-23T00:05:00.000Z";
async function withoutKricEscalatorRead(baseRead = pinnedRead) {
  const [inventory, ledger] = await Promise.all([
    candidatePinnedJson(baseRead, "tools/datapack/source-inventory.json"),
    candidatePinnedJson(baseRead, "tools/datapack/release/source-snapshots.json"),
  ]);
  inventory.sources = inventory.sources.filter(({ id }) => id !== KRIC_ESCALATOR);
  const filteredLedger = ledger.filter(({ sourceId }) => sourceId !== KRIC_ESCALATOR);
  const overrides = new Map([
    ["tools/datapack/source-inventory.json", Buffer.from(JSON.stringify(inventory))],
    ["tools/datapack/release/source-snapshots.json", Buffer.from(JSON.stringify(filteredLedger))],
  ]);
  return async (relative) => overrides.get(relative) ?? baseRead(relative);
}
async function escalatorCandidateInputs({ register = true, snapshotShape = "MIXED" } = {}) {
  const { standard, capitalQueries, pack, snapshot: mixed } = await pinnedTopologyEscalatorInputs();
  const snapshot = snapshotShape === "MIXED" ? mixed : await collectedEscalatorSnapshot(escalatorRosterFor(capitalQueries),
    (tuple) => (Number.parseInt(sha256(tuple.stinCd)[0], 16) < 8 ? [escalatorRowFor(tuple, "대합실")] : []));
  const [inventory, rawLedger, freshness] = await Promise.all(["tools/datapack/source-inventory.json", "tools/datapack/release/source-snapshots.json",
    "release/product-gates/datapack-freshness-sla.json"].map((relative) => candidatePinnedJson(pinnedRead, relative)));
  inventory.sources = inventory.sources.filter(({ id }) => id !== KRIC_ESCALATOR);
  const ledger = rawLedger.filter(({ sourceId }) => sourceId !== KRIC_ESCALATOR);
  const staticAccessibilityClass = freshness.sourceClasses.find(({ id }) => id === "static_accessibility_facility");
  staticAccessibilityClass.sourceIds = staticAccessibilityClass.sourceIds.filter((id) => id !== KRIC_ESCALATOR);
  const snapshotPath = `tools/datapack/sources/${snapshot.snapshotId}.json`;
  const snapshotBytes = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`);
  const standardSource = inventory.sources.find(({ id }) => id === KRIC_STANDARD);
  const license = { ...structuredClone(standardSource.license), type: "PUBLIC_DATA_FREE_USE", evidenceUrl: ESCALATOR_LICENSE_URL };
  const entry = {
    ...structuredClone(standardSource), id: KRIC_ESCALATOR, requiredForProductionPack: false, datasetUrl: ESCALATOR_LICENSE_URL, license, fieldsProvided: ESCALATOR_FIELDS,
    admissionEvidence: { candidateId: KRIC_ESCALATOR, sourceId: KRIC_ESCALATOR, issue: 3036, decision: "APPROVED", licenseEvidenceHash: sha256(canonicalJson(license)) },
  };
  delete entry.accessibilityAdmissionEvidence;
  inventory.sources.push(entry);
  staticAccessibilityClass.sourceIds.push(KRIC_ESCALATOR);
  let row = null;
  if (register) {
    entry.accessibilityAdmissionEvidence = {
      issue: 3036, decision: "APPROVED", productionUseAllowed: true, licenseEvidenceHash: entry.admissionEvidence.licenseEvidenceHash,
      snapshotId: snapshot.snapshotId, snapshotPath, capturedAt: snapshot.capturedAt, observedAt: snapshot.observedAt, freshUntil: snapshot.freshUntil,
      rawSha256: snapshot.rawSha256, contentSha256: snapshot.contentSha256, schemaFingerprint: snapshot.schemaFingerprint,
      snapshotFileSha256: sha256(snapshotBytes), absenceEvidenceMode: snapshot.absenceEvidenceMode,
    };
    const standardRow = ledger.find(({ snapshotId }) => snapshotId === validateLineage(ledger).headsBySource[KRIC_STANDARD]);
    const { diffSummary: _diff, ...template } = structuredClone(standardRow);
    row = {
      ...template, sourceId: KRIC_ESCALATOR, snapshotId: snapshot.snapshotId, previousSnapshotId: null, retrievedAt: snapshot.capturedAt, sourceUpdatedAt: snapshot.observedAt,
      rowCount: snapshot.rowCount, coverageCount: snapshot.queryCount, contentSha256: snapshot.contentSha256, schemaFingerprint: snapshot.schemaFingerprint,
      redactedRequestFingerprint: snapshot.redactedRequestFingerprint,
      freshnessExpiresAt: deriveFreshnessExpiresAt({ policy: freshness, sourceClassId: "static_accessibility_facility", basisAt: snapshot.capturedAt, evaluationAt: snapshot.capturedAt }),
      rawReceipt: { ...template.rawReceipt, sourceId: KRIC_ESCALATOR, snapshotId: snapshot.snapshotId, snapshotRawSha256: snapshot.rawSha256, capturedAt: snapshot.capturedAt, snapshotFileSha256: sha256(snapshotBytes), storedAt: ESCALATOR_STORED_AT },
    };
    ledger.push(row);
  }
  const overrides = new Map([
    ["tools/datapack/source-inventory.json", Buffer.from(JSON.stringify(inventory))],
    ["tools/datapack/release/source-snapshots.json", Buffer.from(JSON.stringify(ledger))],
    ["release/product-gates/datapack-freshness-sla.json", Buffer.from(JSON.stringify(freshness))],
    [snapshotPath, snapshotBytes],
  ]);
  const read = async (relative) => overrides.get(relative) ?? pinnedRead(relative);
  return { read, inventory, ledger, freshness, snapshot, snapshotBytes, snapshotPath, standard, pack, row, entry };
}
const escalatorClock = "2026-10-23T12:29:43.916Z";
const resolveWith = (inputs, overrides = {}) => resolveKricEscalatorSnapshot({
  sourceInventory: inputs.inventory, sourceSnapshots: inputs.ledger, freshnessPolicy: inputs.freshness, evaluatedAt: escalatorClock, read: inputs.read, ...overrides,
});

test("#3036 에스컬레이터 원천은 등록 전에는 후보 입력이 아니고, 등록되면 원장 head·snapshot·영수증·신선도·약관에 결속된 snapshot을 쓴다", async () => {
  const readWithoutEscalator = await withoutKricEscalatorRead();
  const [inventory, ledger, freshness] = await Promise.all(["tools/datapack/source-inventory.json", "tools/datapack/release/source-snapshots.json",
    "release/product-gates/datapack-freshness-sla.json"].map((relative) => candidatePinnedJson(readWithoutEscalator, relative)));
  assert.equal(await resolveKricEscalatorSnapshot({ sourceInventory: inventory, sourceSnapshots: ledger, freshnessPolicy: freshness, evaluatedAt: escalatorClock, read: readWithoutEscalator }), null, "inventory 항목이 없는 후보 입력");
  const staged = await escalatorCandidateInputs({ register: false });
  assert.equal(await resolveWith(staged), null, "첫 등록 전 항목");
  for (const shape of ["MIXED", "00"]) {
    const registered = await escalatorCandidateInputs({ snapshotShape: shape });
    const resolved = await resolveWith(registered);
    assert.deepEqual(resolved.snapshot, registered.snapshot, shape);
    assert.equal(resolved.snapshot.providerResultCode, shape);
    assert.deepEqual(resolved.row, registered.row, shape);
  }
});

test("#3036 반증: 에스컬레이터 원천 결속의 각 항을 어기면 후보 입력 선택이 실패한다", async () => {
  const cases = [
    ["첫 등록 전 항목에 원장 행", async () => { const staged = await escalatorCandidateInputs({ register: false }); const registered = await escalatorCandidateInputs(); return [staged, { sourceSnapshots: registered.ledger }]; }, /nationwide candidate KRIC escalator first registration state is invalid/],
    ["증거가 원장 head가 아님", async (inputs) => { inputs.entry.accessibilityAdmissionEvidence.snapshotId = `${KRIC_ESCALATOR}-20261022T000000000Z`; }, /nationwide candidate KRIC escalator admission is not the ledger head/],
    ["snapshot 경로가 정본 경로가 아님", async (inputs) => { inputs.entry.accessibilityAdmissionEvidence.snapshotPath = "tools/datapack/sources/other.json"; }, /nationwide candidate KRIC escalator snapshot path mismatch/],
    ["snapshot 파일 바이트", async (inputs) => { inputs.entry.accessibilityAdmissionEvidence.snapshotFileSha256 = "0".repeat(64); }, /nationwide candidate KRIC escalator snapshot does not match its admission/],
    ["증거 raw hash", async (inputs) => { inputs.entry.accessibilityAdmissionEvidence.rawSha256 = "0".repeat(64); }, /nationwide candidate KRIC escalator snapshot does not match its admission/],
    ["원장 영수증 raw hash", async (inputs) => { inputs.row.rawReceipt.snapshotRawSha256 = "0".repeat(64); }, /nationwide candidate KRIC escalator snapshot does not match the ledger head/],
    ["원장 content hash", async (inputs) => { inputs.row.contentSha256 = "0".repeat(64); }, /nationwide candidate KRIC escalator snapshot does not match the ledger head/],
    ["원장 신선도가 정책과 다름", async (inputs) => { inputs.row.freshnessExpiresAt = "2027-12-31T00:00:00.000Z"; }, /nationwide candidate KRIC escalator freshness does not match the freshness policy/],
    ["만료", async () => [await escalatorCandidateInputs(), { evaluatedAt: "2027-02-01T00:00:00.000Z" }], /nationwide candidate KRIC escalator snapshot is expired/],
    ["후보 시계 뒤의 관측", async () => [await escalatorCandidateInputs(), { evaluatedAt: "2026-10-22T23:59:59.999Z" }], /nationwide candidate KRIC escalator snapshot is observed after the candidate clock/],
    ["원문 저장 전 후보 시계", async () => [await escalatorCandidateInputs(), { evaluatedAt: "2026-10-23T00:04:59.999Z" }], /nationwide candidate clock precedes the raw object storage of a cited source: kric-station-escalator-detailed/],
    ["약관 해시", async (inputs) => { inputs.entry.license.attribution = "tampered"; }, /nationwide candidate KRIC escalator license evidence does not match the inventory license/],
    ["시설 사용 불허", async (inputs) => { inputs.entry.capabilities.facility.productionUseAllowed = false; }, /nationwide candidate KRIC escalator is not admitted for production facility use/],
    ["필수 원천으로 표시", async (inputs) => { inputs.entry.requiredForProductionPack = true; }, /nationwide candidate KRIC escalator is not admitted for production facility use/],
  ];
  for (const [term, tamper, pattern] of cases) {
    const inputs = await escalatorCandidateInputs();
    const result = await tamper(inputs);
    const [target, overrides] = Array.isArray(result) ? result : [inputs, {}];
    await assert.rejects(resolveWith(target, overrides), pattern, term);
  }
});

test("#3036 등록된 에스컬레이터 원천은 전국 후보에서 원천 밖 UNKNOWN 칸만 원문 규칙대로 바꾸고 팩 원천 목록에 실린다", async () => {
  const inputs = await escalatorCandidateInputs();
  const prepare = (readRepositoryFile) => prepareNationwideCandidate({ readRepositoryFile, requestedBy: "data-operator-lead", approvedBy: "data-release-authority", releaseSequence: 122 });
  const [{ finalPack: before }, { finalPack: after }] = [await prepare(await withoutKricEscalatorRead()), await prepare(inputs.read)];
  const cell = ({ stationId, lineId, facilityType }) => `${stationId}|${lineId}|${facilityType}`;
  const beforeCells = new Map(before.stationFacilityEvidence.map((row) => [cell(row), row]));
  const expected = expectedEscalatorStates({ snapshot: inputs.snapshot, pack: after });
  const escalatorEvidence = after.stationFacilityEvidence.filter(isKricEscalator);
  assert.deepEqual(escalatorEvidence.map((row) => [`${row.stationId}|${row.lineId}`, `${row.evidenceKind}:${row.statusMeaning}`]).sort(), [...expected].sort());
  for (const row of after.stationFacilityEvidence.filter((evidence) => !isKricEscalator(evidence))) {
    assert.deepEqual(row, beforeCells.get(cell(row)), `${cell(row)}: 에스컬레이터가 쓰지 않은 칸은 그대로다`);
  }
  // 바뀐 칸은 표준의 원천 밖 UNKNOWN이었거나, 표준 조회가 결과 03이라 증거가 없던 칸(까치산 2호선)이다.
  const opened = escalatorEvidence.filter((row) => !beforeCells.has(cell(row)));
  for (const row of escalatorEvidence.filter((evidence) => beforeCells.has(cell(evidence)))) {
    assert.deepEqual([beforeCells.get(cell(row)).evidenceKind, beforeCells.get(cell(row)).statusMeaning], ["UNKNOWN", "SOURCE_DOES_NOT_COVER_TYPE"], `${cell(row)}: 바뀐 칸은 원천 밖 UNKNOWN이었다`);
  }
  const standardTerminal = inputs.standard.queries.filter(({ providerResultCode }) => providerResultCode === "03").map(({ stationId, lineId }) => `${stationId}|${lineId}|ESCALATOR`);
  assert.deepEqual(opened.map(cell), standardTerminal.filter((key) => escalatorEvidence.some((row) => cell(row) === key)));
  assert.deepEqual(opened.map(cell), ["station-b35616704ce3|seoul-2|ESCALATOR"]);
  assert.equal(after.stationFacilityEvidence.length, before.stationFacilityEvidence.length + opened.length);
  assert.deepEqual(after.facilities.filter((facility) => !isKricEscalator(facility)), before.facilities);
  assert.equal(after.facilities.filter(isKricEscalator).length, inputs.snapshot.queries.reduce((sum, { rows }) => sum + rows.length, 0));
  assert.ok(escalatorEvidence.some(({ evidenceKind }) => evidenceKind === "NOT_EXISTS") && escalatorEvidence.some(({ evidenceKind }) => evidenceKind === "EXISTS"));

  // build-datapack은 시설·부재 증거 행의 원천을 팩 원천 목록의 coverageScope로 출처 기록에 묶는다. 인용한 원천은 모두 목록에 있어야 한다.
  const packSourceIds = new Set(after.sourceInventory.map(({ id }) => id));
  const cited = new Set([...after.facilities, ...after.stationFacilityEvidence].map(({ sourceId }) => sourceId));
  assert.deepEqual([...cited].filter((sourceId) => !packSourceIds.has(sourceId)), []);
  const packSource = after.sourceInventory.find(({ id }) => id === KRIC_ESCALATOR);
  assert.deepEqual(packSource.coverageScope, inputs.entry.coverageScope);
  assert.equal(packSource.updatedAt, inputs.snapshot.capturedAt);
  assert.deepEqual(packSource.fields, ESCALATOR_FIELDS);
  assert.equal(before.sourceInventory.some(({ id }) => id === KRIC_ESCALATOR), false);
});

test("#3036 첫 등록 전 에스컬레이터 항목은 전국 후보 팩을 바꾸지 않는다", async () => {
  const staged = await escalatorCandidateInputs({ register: false });
  const prepare = (readRepositoryFile) => prepareNationwideCandidate({ readRepositoryFile, requestedBy: "data-operator-lead", approvedBy: "data-release-authority", releaseSequence: 122 });
  const [{ finalPack: before }, { finalPack: after }] = [await prepare(await withoutKricEscalatorRead()), await prepare(staged.read)];
  assert.deepEqual(after.facilities, before.facilities);
  assert.deepEqual(after.stationFacilityEvidence, before.stationFacilityEvidence);
  assert.deepEqual(after.sourceInventory, before.sourceInventory);
});

async function buildRegionalWheelchairLiftKricFixture() {
  const { snapshot, pack, stationId } = await pinnedCapitalKricInputs();
  const rosterSnapshot = JSON.parse(await readFile(path.join(root, "tools/datapack/sources/kric-nationwide-route-rosters-20261001T050420765Z.json"), "utf8"));
  const allRosterStations = rosterSnapshot.rosters.flatMap((r) => r.stations);
  const djRows = allRosterStations.filter((r) => r.railOprIsttCd === "DJ" && r.lnCd === "1");
  const gjRows = allRosterStations.filter((r) => r.railOprIsttCd === "GJ" && r.lnCd === "1");
  const stationByNormName = (lineId) => {
    const lineStationIds = new Set(pack.stationLines.filter((sl) => sl.lineId === lineId).map((sl) => sl.stationId));
    return new Map(
      pack.stations
        .filter((s) => lineStationIds.has(s.id))
        .map((s) => [s.nameKo.replace(/\([^)]*\)/g, "").replace(/역$/, "").trim(), s.id]),
    );
  };
  const djStationByName = stationByNormName("line-7051a9c2525c");
  const gjStationByName = stationByNormName("line-e57a361e8892");
  const regionalRoster = [
    ...djRows.map((row) => {
      const sid = djStationByName.get(row.stinNm.replace(/\([^)]*\)/g, "").replace(/역$/, "").trim());
      return {
        stationId: sid,
        lineId: "line-7051a9c2525c",
        railOprIsttCd: "DJ",
        lnCd: "1",
        stinCd: row.stinCd,
        canonicalMappings: [{ artifactId: "bundled-capital", stationId: sid, lineId: "line-7051a9c2525c" }],
      };
    }),
    ...gjRows.map((row) => {
      const sid = gjStationByName.get(row.stinNm.replace(/\([^)]*\)/g, "").replace(/역$/, "").trim());
      return {
        stationId: sid,
        lineId: "line-e57a361e8892",
        railOprIsttCd: "GJ",
        lnCd: "1",
        stinCd: row.stinCd,
        canonicalMappings: [{ artifactId: "bundled-capital", stationId: sid, lineId: "line-e57a361e8892" }],
      };
    }),
  ];
  const jungangnoId = stationId("중앙로");
  const yangdongId = stationId("양동시장");
  const { snapshot: regionalCollected } = await collectKricStandardAccessibilityObservation({
    sourceId: KRIC_STANDARD,
    roster: regionalRoster,
    serviceKey: "fixture-only-key",
    now: new Date("2026-11-10T00:00:00.000Z"),
    fetchImpl: async (url) => {
      const railOprIsttCd = url.searchParams.get("railOprIsttCd");
      const lnCd = url.searchParams.get("lnCd");
      const stinCd = url.searchParams.get("stinCd");
      const target = regionalRoster.find((item) => item.railOprIsttCd === railOprIsttCd && item.lnCd === lnCd && item.stinCd === stinCd);
      const cnvRow = (gubun, dtlLoc, stinFlor = "1") => ({
        dtlLoc, grndDvCd: "2", gubun, imgPath: "", mlFmlDvCd: "", stinFlor, trfcWeakDvCd: "1",
      });
      const baseRows = [
        cnvRow("EV", "대합실-승강장", "1"),
        cnvRow("ES", "1번 출구", "1"),
      ];
      const hasWheelchairLift = (railOprIsttCd === "DJ" && stinCd === "0005") || target?.stationId === yangdongId;
      const liftRows = hasWheelchairLift
        ? [
          cnvRow("WCLF", "대합실 1번 출구 방향", "1"),
          cnvRow("WCLF", "승강장 방향", "2"),
        ]
        : [];
      return { ok: true, status: 200, json: async () => ({ header: { resultCode: "00" }, body: [...baseRows, ...liftRows] }) };
    },
  });
  const regionalEvidence = [];
  for (const { stationId: sid, lineId } of regionalRoster) {
    const sourceId = lineId === "line-7051a9c2525c" ? "daejeon-transportation-accessibility" : "gwangju-transportation-accessibility";
    for (const facilityType of ["ELEVATOR", "ESCALATOR"]) {
      regionalEvidence.push({
        stationId: sid,
        lineId,
        facilityType,
        evidenceKind: "EXISTS",
        sourceId,
        sourceSnapshotId: `${sourceId}-locked`,
        providerRecordHash: sha256(`${sid}:${lineId}:${facilityType}`),
        evidenceHash: sha256(`${sourceId}:rows`),
        provenanceKind: "OFFICIAL_SOURCE",
        installationStatus: "INSTALLED",
        operationalStatus: "UNKNOWN",
        statusMeaning: "STATIC_LOCATION",
        confidence: 80,
        verifiedAt: "2026-11-09T00:00:00.000Z",
        retrievedAt: "2026-11-09T00:00:00.000Z",
        strictRouteEligible: false,
        strictRouteEligibleReason: "OPERATION_STATUS_UNKNOWN",
      });
    }
  }
  const expandedSnapshot = {
    ...snapshot,
    capturedAt: "2026-11-10T00:00:00.000Z",
    observedAt: "2026-11-10T00:00:00.000Z",
    queries: [
      ...snapshot.queries.filter((q) => q.lineId !== "line-7051a9c2525c" && q.lineId !== "line-e57a361e8892"),
      ...regionalCollected.queries.map((q) => ({ providerResultCode: "00", ...q })),
    ],
  };
  const packWithRegionalCsv = {
    ...pack,
    stationFacilityEvidence: [...pack.stationFacilityEvidence, ...regionalEvidence],
  };
  return { snapshot: expandedSnapshot, pack: packWithRegionalCsv, jungangnoId, yangdongId, regionalRoster };
}

test("대전(DJ/1, 22역)·광주(GJ/1, 20역) KRIC 역사편의시설 조회는 중앙로·양동시장을 WHEELCHAIR_LIFT EXISTS로, 나머지 40개 역을 NOT_EXISTS로 만들고 지역 CSV의 ELEVATOR·ESCALATOR와 충돌하지 않는다", async () => {
  const { snapshot, pack, jungangnoId, yangdongId } = await buildRegionalWheelchairLiftKricFixture();
  const result = withCapitalKricFacilities({ pack, snapshot });

  const regionalLineIds = new Set(["line-7051a9c2525c", "line-e57a361e8892"]);
  const regionalKricFacilities = result.facilities.filter((f) => isKricStandard(f) && regionalLineIds.has(f.lineId));
  const regionalKricEvidence = result.stationFacilityEvidence.filter((e) => isKricStandard(e) && regionalLineIds.has(e.lineId));

  assert.equal(regionalKricFacilities.length, 4, "중앙로 2건 + 양동시장 2건 = 총 4건의 휠체어리프트 시설 행만 생성된다");
  assert.deepEqual(new Set(regionalKricFacilities.map((f) => f.type)), new Set(["WHEELCHAIR_LIFT"]));
  assert.deepEqual(
    new Set(regionalKricFacilities.map((f) => `${f.stationId}:${f.lineId}:${f.installationStatus}`)),
    new Set([`${jungangnoId}:line-7051a9c2525c:INSTALLED`, `${yangdongId}:line-e57a361e8892:INSTALLED`]),
  );

  assert.equal(regionalKricEvidence.length, 42, "대전 22역 + 광주 20역 = 42개 WHEELCHAIR_LIFT 증거만 생성된다");
  assert.deepEqual(new Set(regionalKricEvidence.map((e) => e.facilityType)), new Set(["WHEELCHAIR_LIFT"]));

  const existsStations = regionalKricEvidence.filter((e) => e.evidenceKind === "EXISTS");
  const notExistsStations = regionalKricEvidence.filter((e) => e.evidenceKind === "NOT_EXISTS");
  assert.equal(existsStations.length, 2);
  assert.deepEqual(
    new Set(existsStations.map((e) => `${e.stationId}:${e.lineId}:${e.statusMeaning}:${e.installationStatus}`)),
    new Set([
      `${jungangnoId}:line-7051a9c2525c:STATIC_LOCATION:INSTALLED`,
      `${yangdongId}:line-e57a361e8892:STATIC_LOCATION:INSTALLED`,
    ]),
  );
  assert.equal(notExistsStations.length, 40);
  assert.deepEqual(
    new Set(notExistsStations.map((e) => `${e.statusMeaning}:${e.installationStatus}`)),
    new Set(["EXHAUSTIVE_LIST_ABSENCE:NOT_INSTALLED"]),
  );

  const regionalCsvEvidence = result.stationFacilityEvidence.filter((e) => regionalLineIds.has(e.lineId) && !isKricStandard(e));
  assert.equal(regionalCsvEvidence.length, 84, "지역 CSV의 ELEVATOR·ESCALATOR 증거 84건(42역 × 2유형)은 그대로 유지된다");
});

test("반증: 대전·광주 KRIC 조회에 역 누락·비정상 결과 코드·코드 불일치가 있으면 Fail-Closed로 거부한다", async () => {
  const { snapshot, pack } = await buildRegionalWheelchairLiftKricFixture();

  // 1. 대전 1개 역 누락
  const missingOneDj = {
    ...snapshot,
    queries: snapshot.queries.filter((q) => !(q.lineId === "line-7051a9c2525c" && q.stinCd === "0005")),
  };
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: missingOneDj }),
    /KRIC regional wheelchair-lift coverage incomplete/,
  );

  // 2. 광주 1개 역이 결과 03 (UNVERIFIED_EVIDENCE_BLOCKED)
  const blockedOneGj = {
    ...snapshot,
    queries: snapshot.queries.map((q) => (q.lineId === "line-e57a361e8892" && q.stinCd === "100"
      ? { ...q, providerResultCode: "03", status: "UNVERIFIED_EVIDENCE_BLOCKED", rows: [] }
      : q)),
  };
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: blockedOneGj }),
    /KRIC regional wheelchair-lift/,
  );

  // 3. 대전 노선 역에 잘못된 railOprIsttCd 코드
  const wrongCodeDj = {
    ...snapshot,
    queries: snapshot.queries.map((q) => (q.lineId === "line-7051a9c2525c" && q.stinCd === "0001"
      ? { ...q, railOprIsttCd: "S1" }
      : q)),
  };
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: wrongCodeDj }),
    /KRIC regional wheelchair-lift/,
  );

  // 4. 컷오버 이후 시각인데 대전·광주 쿼리가 통째로 누락된 경우
  const missingAllRegionalAfterCutover = {
    ...snapshot,
    capturedAt: "2026-11-10T00:00:00.000Z",
    queries: snapshot.queries.filter((q) => q.lineId !== "line-7051a9c2525c" && q.lineId !== "line-e57a361e8892"),
  };
  assert.throws(
    () => withCapitalKricFacilities({ pack, snapshot: missingAllRegionalAfterCutover }),
    /KRIC regional wheelchair-lift coverage incomplete/,
  );

  // 5. KRIC 에스컬레이터 원천(kric-station-escalator-detailed)에 대전·광주 조회(결과 00·03 포함)가 들어 있어도
  // 지역 에스컬레이터 CSV 증거와 충돌하거나 휠체어리프트 커버리지 실패를 일으키지 않고 무시한다.
  const afterStandard = withCapitalKricFacilities({ pack, snapshot });
  const escalatorWithRegional = {
    ...snapshot,
    sourceId: "kric-station-escalator-detailed",
    snapshotId: "kric-station-escalator-detailed-20261110T000000000Z",
    queries: snapshot.queries.map((q) => {
      if (q.lineId === "line-e57a361e8892" && q.stinCd === "100") {
        return { ...q, providerResultCode: "03", status: "UNVERIFIED_EVIDENCE_BLOCKED", rows: [] };
      }
      if (q.lineId === "line-7051a9c2525c" || q.lineId === "line-e57a361e8892") {
        return { ...q, providerResultCode: "00", status: "PRESENT", rows: [{ dtlLoc: "1번출구", exitNo: "1" }] };
      }
      return { ...q, providerResultCode: "00", status: "EMPTY", rows: [] };
    }),
  };
  const afterEscalator = withCapitalKricFacilities({
    pack: { ...pack, ...afterStandard },
    snapshot: escalatorWithRegional,
  });
  const regionalLineIds = new Set(["line-7051a9c2525c", "line-e57a361e8892"]);
  assert.equal(
    afterEscalator.facilities.filter((f) => f.sourceId === "kric-station-escalator-detailed" && regionalLineIds.has(f.lineId)).length,
    0,
  );
  assert.equal(
    afterEscalator.stationFacilityEvidence.filter((e) => e.sourceId === "kric-station-escalator-detailed" && regionalLineIds.has(e.lineId)).length,
    0,
  );
});

test("resolveIncheonAccessibilityRematerialization은 기반 팩이 head와 일치하면 읽기를 생략하고, 후속 스냅샷이 앞서면 검증된 바이트를 반환하며 변조 시 fail closed한다", async () => {
  const [sourceInventory, snapshots, baseFixture] = await Promise.all([
    readFile(path.join(root, "tools/datapack/source-inventory.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "tools/datapack/release/source-snapshots.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "tools/datapack/release/capital-production-canonical-pack.json"), "utf8").then(JSON.parse),
  ]);
  const pack = baseFixture.packs[0];
  const incheonSource = sourceInventory.sources.find(({ id }) => id === "incheon-transit-accessibility");
  const headId = incheonSource.registrationEvidence.snapshotId;
  const headRow = snapshots.find(({ snapshotId }) => snapshotId === headId);
  const fanIn = {
    selectedSources: [{
      sourceId: "incheon-transit-accessibility",
      snapshotId: headRow.snapshotId,
      contentSha256: headRow.contentSha256,
      rawSha256: headRow.rawSha256,
    }],
  };

  // 1. 기반 팩 행과 sourceInventory.updatedAt이 모두 head와 일치하면 추가 파일 읽기 없이 null을 반환한다(고정 입력 매니페스트 보존).
  const matchedPack = {
    sourceInventory: [{ id: "incheon-transit-accessibility", updatedAt: incheonSource.registrationEvidence.capturedAt }],
    facilities: [{ sourceId: "incheon-transit-accessibility", sourceSnapshotId: headRow.snapshotId, evidenceHash: headRow.contentSha256 }],
    stationFacilityEvidence: [{ sourceId: "incheon-transit-accessibility", sourceSnapshotId: headRow.snapshotId, evidenceHash: headRow.contentSha256 }],
  };
  let readCalls = 0;
  const noRead = async () => { readCalls += 1; throw new Error("unexpected read"); };
  assert.equal(await resolveIncheonAccessibilityRematerialization({ pack: matchedPack, fanIn, sourceInventory, snapshots, read: noRead }), null);
  assert.equal(readCalls, 0);

  // 1b. 행은 같아도 sourceInventory.updatedAt이 구버전이면 재물질화를 건너뛰지 않고 head 바이트를 읽는다.
  const staleSourceMetaPack = {
    ...matchedPack,
    sourceInventory: [{ id: "incheon-transit-accessibility", updatedAt: "2026-08-28T04:33:56.000Z" }],
  };
  const diskRead = (rel) => readFile(path.join(root, rel));
  const rematForStaleMeta = await resolveIncheonAccessibilityRematerialization({
    pack: staleSourceMetaPack, fanIn, sourceInventory, snapshots, read: diskRead,
  });
  assert.equal(rematForStaleMeta.snapshot.snapshotId, headRow.snapshotId);

  // 2. 기반 팩 행이 구버전이면 fan-in head 스냅샷 바이트를 읽고 해시를 검증해 반환한다.
  const stalePack = {
    sourceInventory: [{ id: "incheon-transit-accessibility", updatedAt: "2026-08-28T04:33:56.000Z" }],
    facilities: [{ sourceId: "incheon-transit-accessibility", sourceSnapshotId: "incheon-transit-accessibility-20260828T043356000Z", evidenceHash: "0".repeat(64) }],
    stationFacilityEvidence: [{ sourceId: "incheon-transit-accessibility", sourceSnapshotId: "incheon-transit-accessibility-20260828T043356000Z", evidenceHash: "0".repeat(64) }],
  };
  const remat = await resolveIncheonAccessibilityRematerialization({ pack: stalePack, fanIn, sourceInventory, snapshots, read: diskRead });
  assert.equal(remat.snapshotPath, `tools/datapack/sources/${headRow.snapshotId}.json`);
  assert.equal(remat.snapshot.snapshotId, headRow.snapshotId);
  assert.equal(sha256(remat.bytes), incheonSource.registrationEvidence.snapshotFileSha256);

  // 2b. rematerializeIncheonAccessibilityIntoFixture는 sourceId 기준으로만 기존 행을 교체하고 타 원천의 facility-incheon-* 행은 보존한다.
  const incheonTopPath = sourceInventory.sources.find(({ id }) => id === "incheon-transit-station-info").topologyAdmissionEvidence.snapshotPath;
  const incheonTopology = JSON.parse(await diskRead(incheonTopPath));
  const incheonTopId = path.basename(incheonTopPath, ".json");
  const fixtureCopy = structuredClone(baseFixture);
  const foreignFacility = {
    id: "facility-incheon-foreign-keep",
    stationId: fixtureCopy.packs[0].stations[0].id,
    lineId: fixtureCopy.packs[0].lines[0].id,
    sourceId: "kric-station-convenience-standard",
    type: "ELEVATOR",
  };
  const nonPrefixedOldIncheonFacility = {
    id: "legacy-incheon-acc-row",
    stationId: fixtureCopy.packs[0].stations[0].id,
    lineId: fixtureCopy.packs[0].lines[0].id,
    sourceId: "incheon-transit-accessibility",
    sourceSnapshotId: "incheon-transit-accessibility-20260828T043356000Z",
    type: "ELEVATOR",
  };
  fixtureCopy.packs[0].facilities.push(foreignFacility, nonPrefixedOldIncheonFacility);
  const rematerialized = rematerializeIncheonAccessibilityIntoFixture({
    materializedFixture: fixtureCopy,
    incheonAccessibility: remat,
    incheonTopology,
    incheonTopologySnapshotId: incheonTopId,
    sourceInventory,
    evaluatedAt: new Date(Date.parse(remat.snapshot.capturedAt) + 60_000).toISOString(),
  });
  const rematPack = rematerialized.packs[0];
  assert.ok(rematPack.facilities.some(({ id }) => id === "facility-incheon-foreign-keep"), "타 원천의 facility-incheon-* 행이 보존되어야 한다");
  assert.equal(rematPack.facilities.some(({ id }) => id === "legacy-incheon-acc-row"), false, "구 인천 접근성 행은 id 접두사와 무관하게 제거되어야 한다");
  const newIncheonFacs = rematPack.facilities.filter(({ sourceId }) => sourceId === "incheon-transit-accessibility");
  const newIncheonEv = rematPack.stationFacilityEvidence.filter(({ sourceId }) => sourceId === "incheon-transit-accessibility");
  assert.equal(newIncheonFacs.length, 213);
  assert.equal(newIncheonEv.length, 213);
  assert.ok(newIncheonFacs.every((r) => r.sourceSnapshotId === headRow.snapshotId && r.evidenceHash === headRow.contentSha256));
  assert.ok(newIncheonEv.every((r) => r.sourceSnapshotId === headRow.snapshotId && r.evidenceHash === headRow.contentSha256));
  assert.equal(
    rematPack.sourceInventory.find(({ id }) => id === "incheon-transit-accessibility")?.updatedAt,
    remat.snapshot.capturedAt,
  );

  // 3. 등록 파일 바이트가 변조되면 fail closed로 거부한다.
  await assert.rejects(
    resolveIncheonAccessibilityRematerialization({
      pack: stalePack,
      fanIn,
      sourceInventory,
      snapshots,
      read: async () => Buffer.from("{}\n"),
    }),
    /nationwide candidate input digest mismatch for incheon-transit-accessibility/,
  );

  // 4. registrationEvidence.contentSha256이 fan-in head와 다르면 fail closed로 거부한다.
  const driftedInventory = structuredClone(sourceInventory);
  driftedInventory.sources.find(({ id }) => id === "incheon-transit-accessibility").registrationEvidence.contentSha256 = "0".repeat(64);
  await assert.rejects(
    resolveIncheonAccessibilityRematerialization({
      pack: stalePack,
      fanIn,
      sourceInventory: driftedInventory,
      snapshots,
      read: diskRead,
    }),
    /registration does not match fan-in head/,
  );
});
