import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyCurrentStaticNetworkSuccessorHeads } from "./activate-current-source-set.mjs";
import {
  MIN_KEEP_RECENT_PER_SOURCE,
  collectHistoricalAdmissionPinnedIds,
  collectV2SuccessorPredecessorIds,
  compactSourceSnapshotsLedger,
  parseCompactLedgerArgs,
} from "./compact-source-snapshots-ledger.mjs";
import { buildSnapshotDiff, validateLineage } from "./source-snapshot-policy.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("compactSourceSnapshotsLedger는 활성 head·후보 고정 스냅샷과 전체 lineage를 보존하면서 과거 인라인 대용량 필드를 압축한다", async () => {
  const [ledger, candidate] = await Promise.all([
    readFile(path.join(ROOT, "tools/datapack/release/source-snapshots.json"), "utf8").then(JSON.parse),
    readFile(path.join(ROOT, "tools/datapack/release/candidate-build-spec.json"), "utf8").then(JSON.parse),
  ]);
  const beforeLineage = validateLineage(ledger);
  const pinnedIds = candidate.sourceSnapshotIds;
  const beforeSelected = ledger.filter(({ snapshotId }) => pinnedIds.includes(snapshotId));
  const beforeSelectedHash = sha256(JSON.stringify(beforeSelected));

  const { compacted, archivedEntries, stats } = compactSourceSnapshotsLedger(ledger, {
    keepRecentPerSource: 3,
    pinnedSnapshotIds: pinnedIds,
  });

  const afterLineage = validateLineage(compacted);
  assert.deepEqual(afterLineage.headsBySource, beforeLineage.headsBySource);
  assert.deepEqual(afterLineage.chainsBySource, beforeLineage.chainsBySource);

  const afterSelected = compacted.filter(({ snapshotId }) => pinnedIds.includes(snapshotId));
  assert.equal(sha256(JSON.stringify(afterSelected)), beforeSelectedHash, "후보 선택 스냅샷 집합 해시가 1비트도 변하면 안 된다");
  assert.equal(archivedEntries.length, stats.compactedEntries);
  assert.ok(stats.afterBytes <= stats.beforeBytes);

  for (const archived of archivedEntries) {
    const compactedRow = compacted.find(({ snapshotId }) => snapshotId === archived.snapshotId);
    assert.ok(compactedRow?.compactedInlinePayloadDigests, "압축된 과거 행은 필드별 SHA-256 다이제스트를 보존해야 한다");
    for (const [field, digest] of Object.entries(compactedRow.compactedInlinePayloadDigests)) {
      assert.equal(compactedRow[field], undefined);
      assert.equal(digest, sha256(JSON.stringify(archived[field])));
    }
  }

  // 멱등성: 이미 압축된 원장을 다시 압축하면 추가 아카이브 0건이고 바이트가 동일하다.
  const secondPass = compactSourceSnapshotsLedger(compacted, {
    keepRecentPerSource: 3,
    pinnedSnapshotIds: pinnedIds,
  });
  assert.equal(secondPass.stats.compactedEntries, 0);
  assert.equal(secondPass.archivedEntries.length, 0);
  assert.equal(secondPass.stats.afterBytes, secondPass.stats.beforeBytes);
});

test("compactSourceSnapshotsLedger는 대용량 인라인 필드가 있는 미압축 계보에서 루트·고정·최근 3건을 보존하고 대폭 축소한다", () => {
  const heavyHashes = Array.from({ length: 200 }, (_, i) => sha256(`row-${i}`));
  const heavyPayload = { stations: Array.from({ length: 50 }, (_, i) => ({ id: `st-${i}`, name: `역-${i}`, meta: "x".repeat(80) })) };
  const schemaFp = sha256("sample-schema");
  const requestFp = sha256("sample-request");
  const rows = [];
  for (let index = 0; index < 7; index += 1) {
    const retrievedAt = `2026-11-0${index + 1}T00:00:00.000Z`;
    const row = {
      snapshotId: `sample-source-2026110${index + 1}`,
      sourceId: "sample-source",
      previousSnapshotId: index === 0 ? null : `sample-source-2026110${index}`,
      retrievedAt,
      sourceUpdatedAt: retrievedAt,
      snapshotStatus: "LOCKED",
      rawSha256: sha256(`raw-${index}`),
      contentSha256: sha256(`content-${index}`),
      schemaFingerprint: schemaFp,
      redactedRequestFingerprint: requestFp,
      rowCount: 100,
      coverageCount: 100,
      providerRecordHashes: heavyHashes,
      publicStaticNetworkV2Observation: heavyPayload,
    };
    if (index > 0) {
      row.diffSummary = buildSnapshotDiff(rows[index - 1], row);
    }
    rows.push(row);
  }
  const beforeLineage = validateLineage(rows);
  const pinnedId = "sample-source-20261102";
  const { compacted, archivedEntries, stats } = compactSourceSnapshotsLedger(rows, {
    keepRecentPerSource: 3,
    pinnedSnapshotIds: [pinnedId],
  });
  const afterLineage = validateLineage(compacted);
  assert.deepEqual(afterLineage, beforeLineage);
  // index 0(root), 1(pinned), 4·5·6(recent 3) 보존 -> index 2·3(2건)만 압축된다.
  assert.equal(stats.compactedEntries, 2);
  assert.deepEqual(archivedEntries.map((r) => r.snapshotId), ["sample-source-20261103", "sample-source-20261104"]);
  assert.ok(stats.afterBytes < stats.beforeBytes * 0.8);
  assert.deepEqual(compacted[0], rows[0]);
  assert.deepEqual(compacted[1], rows[1]);
  assert.deepEqual(compacted.slice(4), rows.slice(4));
  for (const idx of [2, 3]) {
    assert.equal(compacted[idx].providerRecordHashes, undefined);
    assert.equal(compacted[idx].publicStaticNetworkV2Observation, undefined);
    assert.equal(compacted[idx].compactedInlinePayloadDigests.providerRecordHashes, sha256(JSON.stringify(heavyHashes)));
    assert.equal(compacted[idx].compactedInlinePayloadDigests.publicStaticNetworkV2Observation, sha256(JSON.stringify(heavyPayload)));
  }

  // rootSupersession 행과 supersededHeadSnapshotId 대상 행 모두 보존된다.
  const supersededRows = structuredClone(rows.slice(0, 2));
  const resetRow = {
    ...structuredClone(rows[2]),
    snapshotId: "sample-source-reset-20261103",
    previousSnapshotId: null,
    rootSupersession: {
      schemaVersion: 1,
      artifactKind: "source-root-supersession",
      sourceId: "sample-source",
      supersededHeadSnapshotId: supersededRows[1].snapshotId,
      supersededHeadRawSha256: supersededRows[1].rawSha256,
      supersededHeadSchemaFingerprint: supersededRows[1].schemaFingerprint,
      reasonCode: "CANONICAL_SOURCE_CONTRACT_RESET",
    },
  };
  delete resetRow.diffSummary;
  const resetChain = [...supersededRows, resetRow];
  for (let index = 3; index < 7; index += 1) {
    const row = {
      ...structuredClone(rows[index]),
      previousSnapshotId: index === 3 ? resetRow.snapshotId : rows[index - 1].snapshotId,
    };
    row.diffSummary = buildSnapshotDiff(resetChain.at(-1), row);
    resetChain.push(row);
  }
  const resetResult = compactSourceSnapshotsLedger(resetChain, { keepRecentPerSource: 2 });
  assert.deepEqual(resetResult.compacted[1], resetChain[1], "supersededHeadSnapshotId 행은 원형 보존되어야 한다");
  assert.deepEqual(resetResult.compacted[2], resetChain[2], "rootSupersession 행은 원형 보존되어야 한다");
  assert.equal(resetResult.stats.compactedEntries, 2);
});

test("compactSourceSnapshotsLedger와 CLI 인자 파서는 잘못된 보존 개수·비정수 문자열·미지원 플래그를 fail closed로 거부한다", () => {
  assert.equal(MIN_KEEP_RECENT_PER_SOURCE, 2);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: 0 }), /keepRecentPerSource/);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: -1 }), /keepRecentPerSource/);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: 1 }), /keepRecentPerSource.*>= 2/);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: 1.5 }), /keepRecentPerSource/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "3abc"]), /positive integer/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "0"]), /positive integer/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "1"]), /positive integer.*>= 2/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "999999999999999999999"]), /positive integer.*>= 2/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--unknown", "x"]), /unknown flag/);
  assert.throws(() => parseCompactLedgerArgs([]), /--ledger is required/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--preserve-admission", "adm.json"]), /--preserve-admission requires --candidate/);
  assert.deepEqual(
    parseCompactLedgerArgs(["--ledger", "a.json", "--candidate", "c.json", "--preserve-admission", "adm.json", "--check"]),
    { ledger: "a.json", candidate: "c.json", preserveAdmissions: ["adm.json"], keepRecent: 3, check: true },
  );
  assert.deepEqual(
    parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "2", "--check"]),
    { ledger: "a.json", keepRecent: 2, check: true },
  );
  assert.deepEqual(
    parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "5", "--check"]),
    { ledger: "a.json", keepRecent: 5, check: true },
  );
});

test("collectV2SuccessorPredecessorIds는 V2 observation을 가진 활성 head의 직전 previousSnapshotId만 명시적으로 수집한다", () => {
  const snapshots = [
    { snapshotId: "v2-prev", sourceId: "v2-source", previousSnapshotId: null, publicStaticNetworkV2Observation: { schemaVersion: 2 } },
    { snapshotId: "v2-mid", sourceId: "v2-source", previousSnapshotId: "v2-prev", publicStaticNetworkV2Observation: { schemaVersion: 2 } },
    { snapshotId: "v2-head", sourceId: "v2-source", previousSnapshotId: "v2-mid", publicStaticNetworkV2Observation: { schemaVersion: 2 } },
    { snapshotId: "v2-root-only", sourceId: "v2-root-source", previousSnapshotId: null, publicStaticNetworkV2Observation: { schemaVersion: 2 } },
    { snapshotId: "plain-prev", sourceId: "plain-source", previousSnapshotId: null },
    { snapshotId: "plain-head", sourceId: "plain-source", previousSnapshotId: "plain-prev" },
  ];
  const headsBySource = {
    "v2-source": "v2-head",
    "v2-root-source": "v2-root-only",
    "plain-source": "plain-head",
  };
  assert.deepEqual(
    [...collectV2SuccessorPredecessorIds(snapshots, headsBySource)],
    ["v2-mid"],
  );
});

test("compactSourceSnapshotsLedger는 최소 보존 개수(2)로 압축해도 V2 successor head와 직전 predecessor를 보존해 verifyCurrentStaticNetworkSuccessorHeads를 통과한다", async () => {
  const [ledger, candidate, inventory] = await Promise.all([
    readFile(path.join(ROOT, "tools/datapack/release/source-snapshots.json"), "utf8").then(JSON.parse),
    readFile(path.join(ROOT, "tools/datapack/release/candidate-build-spec.json"), "utf8").then(JSON.parse),
    readFile(path.join(ROOT, "tools/datapack/source-inventory.json"), "utf8").then(JSON.parse),
  ]);
  const beforeLineage = validateLineage(ledger);
  const byIdBefore = new Map(ledger.map((row) => [row.snapshotId, row]));
  const v2Sources = ["seoul-metro-route-map-positions", "molit-urban-rail-full-route"];
  const storedAtMs = v2Sources.map((sourceId) => Date.parse(byIdBefore.get(beforeLineage.headsBySource[sourceId]).rawReceipt.storedAt));
  const evaluationNow = new Date(Math.max(...storedAtMs));

  for (const keepRecentPerSource of [2, 3]) {
    const { compacted } = compactSourceSnapshotsLedger(ledger, {
      keepRecentPerSource,
      pinnedSnapshotIds: candidate.sourceSnapshotIds,
    });
    const byIdAfter = new Map(compacted.map((row) => [row.snapshotId, row]));
    for (const sourceId of v2Sources) {
      const headId = beforeLineage.headsBySource[sourceId];
      const beforeHead = byIdBefore.get(headId);
      const afterHead = byIdAfter.get(headId);
      assert.deepEqual(afterHead, beforeHead, `${sourceId} V2 head는 keepRecent=${keepRecentPerSource} 압축 뒤에도 원형 보존되어야 한다`);
      assert.ok(typeof beforeHead.previousSnapshotId === "string" && beforeHead.previousSnapshotId.length > 0);
      const beforePrev = byIdBefore.get(beforeHead.previousSnapshotId);
      const afterPrev = byIdAfter.get(beforeHead.previousSnapshotId);
      assert.deepEqual(afterPrev, beforePrev, `${sourceId} V2 head의 직전 predecessor는 keepRecent=${keepRecentPerSource} 압축 뒤에도 원형 보존되어야 한다`);
      assert.equal(afterPrev.publicStaticNetworkV2Observation?.schemaVersion, 2);
    }

    const verified = verifyCurrentStaticNetworkSuccessorHeads({
      sourceSnapshots: compacted,
      sourceInventory: inventory,
      now: evaluationNow,
    });
    assert.equal(verified.positions.publicStaticNetworkV2Observation.schemaVersion, 2);
    assert.equal(verified.molit.publicStaticNetworkV2Observation.schemaVersion, 2);

    // 반증: 직전 predecessor의 publicStaticNetworkV2Observation이 벗겨지면 검증이 반드시 실패해야 한다.
    for (const sourceId of v2Sources) {
      const broken = structuredClone(compacted);
      const headId = beforeLineage.headsBySource[sourceId];
      const prevId = byIdBefore.get(headId).previousSnapshotId;
      delete broken.find(({ snapshotId }) => snapshotId === prevId).publicStaticNetworkV2Observation;
      assert.throws(
        () => verifyCurrentStaticNetworkSuccessorHeads({ sourceSnapshots: broken, sourceInventory: inventory, now: evaluationNow }),
        /current v2 successor binding is invalid/,
      );
    }
  }
});

test("collectHistoricalAdmissionPinnedIds는 커밋된 historical facility admission의 sourceSetSha256 원장 행을 원형 보존하고 변조를 fail closed로 거부한다", async () => {
  const [ledger, candidate, admission] = await Promise.all([
    readFile(path.join(ROOT, "tools/datapack/release/source-snapshots.json"), "utf8").then(JSON.parse),
    readFile(path.join(ROOT, "tools/datapack/release/candidate-build-spec.json"), "utf8").then(JSON.parse),
    readFile(path.join(ROOT, "tools/datapack/release/facility-source-admission.json"), "utf8").then(JSON.parse),
  ]);
  const historicalPinned = collectHistoricalAdmissionPinnedIds(ledger, {
    candidateBuildSpec: candidate,
    admission,
  });
  assert.equal(historicalPinned.size, 6);
  for (const keepRecentPerSource of [2, 3]) {
    const { compacted } = compactSourceSnapshotsLedger(ledger, {
      keepRecentPerSource,
      pinnedSnapshotIds: [...candidate.sourceSnapshotIds, ...historicalPinned],
    });
    const rechecked = collectHistoricalAdmissionPinnedIds(compacted, {
      candidateBuildSpec: candidate,
      admission,
    });
    assert.deepEqual([...rechecked], [...historicalPinned]);
    const order = compacted.filter(({ snapshotId }) => historicalPinned.has(snapshotId));
    assert.equal(sha256(JSON.stringify(order)), admission.candidate.sourceSetSha256);
  }

  // 반증 1: admission.candidate.sourceSetSha256이 어긋나면 fail closed로 거부한다.
  const tamperedAdmission = structuredClone(admission);
  tamperedAdmission.candidate.sourceSetSha256 = "0".repeat(64);
  assert.throws(
    () => collectHistoricalAdmissionPinnedIds(ledger, { candidateBuildSpec: candidate, admission: tamperedAdmission }),
    /HISTORICAL_ADMISSION_SOURCE_SET_HASH_MISMATCH/,
  );

  // 반증 2: 보호 대상 행의 inline payload가 벗겨지면 해시 불일치로 즉시 거부한다.
  const strippedLedger = structuredClone(ledger);
  const targetRow = strippedLedger.find(({ snapshotId }) => snapshotId === "seoul-metro-accessibility-20260813T213842955Z");
  assert.ok(targetRow?.providerRecordHashes, "historical facility admission 대상 행은 providerRecordHashes를 원형 보존해야 한다");
  delete targetRow.providerRecordHashes;
  assert.throws(
    () => collectHistoricalAdmissionPinnedIds(strippedLedger, { candidateBuildSpec: candidate, admission }),
    /HISTORICAL_ADMISSION_SOURCE_SET_HASH_MISMATCH/,
  );

  // 반증 3: 잘못된 observedAt·hash 입력은 거부한다.
  assert.throws(
    () => collectHistoricalAdmissionPinnedIds(ledger, { candidateBuildSpec: candidate, admission: { observedAt: "not-a-date", candidate: admission.candidate } }),
    /HISTORICAL_ADMISSION_OBSERVED_AT_INVALID/,
  );
  assert.throws(
    () => collectHistoricalAdmissionPinnedIds(ledger, { candidateBuildSpec: candidate, admission: { observedAt: admission.observedAt, candidate: { sourceSetSha256: "bad" } } }),
    /HISTORICAL_ADMISSION_SOURCE_SET_HASH_INVALID/,
  );
});

test("compact-source-snapshots-ledger CLI는 --preserve-admission으로 원장을 압축해도 historical admission 해시를 유지하고 변조 admission은 fail closed로 종료한다", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "compact-ledger-cli-"));
  try {
    const scriptPath = path.join(ROOT, "tools/datapack/compact-source-snapshots-ledger.mjs");
    const ledgerPath = path.join(ROOT, "tools/datapack/release/source-snapshots.json");
    const candidatePath = path.join(ROOT, "tools/datapack/release/candidate-build-spec.json");
    const admissionPath = path.join(ROOT, "tools/datapack/release/facility-source-admission.json");
    const outPath = path.join(workDir, "compacted.json");

    const stdout = execFileSync(process.execPath, [
      scriptPath,
      "--ledger", ledgerPath,
      "--candidate", candidatePath,
      "--preserve-admission", admissionPath,
      "--keep-recent", "2",
      "--output", outPath,
    ], { encoding: "utf8" });
    const stats = JSON.parse(stdout);
    assert.ok(Number.isSafeInteger(stats.totalEntries) && stats.totalEntries > 0);

    const [compacted, candidate, admission] = await Promise.all([
      readFile(outPath, "utf8").then(JSON.parse),
      readFile(candidatePath, "utf8").then(JSON.parse),
      readFile(admissionPath, "utf8").then(JSON.parse),
    ]);
    const recheckedIds = collectHistoricalAdmissionPinnedIds(compacted, {
      candidateBuildSpec: candidate,
      admission,
    });
    assert.equal(recheckedIds.size, 6);

    const tamperedPath = path.join(workDir, "tampered-admission.json");
    const tampered = structuredClone(admission);
    tampered.candidate.sourceSetSha256 = "f".repeat(64);
    await writeFile(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`);
    assert.throws(
      () => execFileSync(process.execPath, [
        scriptPath,
        "--ledger", ledgerPath,
        "--candidate", candidatePath,
        "--preserve-admission", tamperedPath,
        "--check",
      ], { encoding: "utf8", stdio: "pipe" }),
      (error) => error.status === 1 && /HISTORICAL_ADMISSION_SOURCE_SET_HASH_MISMATCH/.test(String(error.stderr)),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
