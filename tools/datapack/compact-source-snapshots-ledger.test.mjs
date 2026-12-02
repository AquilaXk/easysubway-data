import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { compactSourceSnapshotsLedger, parseCompactLedgerArgs } from "./compact-source-snapshots-ledger.mjs";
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
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: 0 }), /keepRecentPerSource/);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: -1 }), /keepRecentPerSource/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "3abc"]), /positive integer/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "0"]), /positive integer/);
  assert.throws(() => parseCompactLedgerArgs(["--ledger", "a.json", "--unknown", "x"]), /unknown flag/);
  assert.throws(() => parseCompactLedgerArgs([]), /--ledger is required/);
  assert.deepEqual(
    parseCompactLedgerArgs(["--ledger", "a.json", "--keep-recent", "5", "--check"]),
    { ledger: "a.json", keepRecent: 5, check: true },
  );
});
