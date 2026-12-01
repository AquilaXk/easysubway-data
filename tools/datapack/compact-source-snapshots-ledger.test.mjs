import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { compactSourceSnapshotsLedger } from "./compact-source-snapshots-ledger.mjs";
import { validateLineage } from "./source-snapshot-policy.mjs";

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
  assert.ok(stats.compactedEntries > 0);
  assert.equal(archivedEntries.length, stats.compactedEntries);
  assert.ok(stats.afterBytes < stats.beforeBytes * 0.5, `50% 이상 축소되어야 한다 (${stats.beforeBytes} -> ${stats.afterBytes})`);

  for (const archived of archivedEntries) {
    const compactedRow = compacted.find(({ snapshotId }) => snapshotId === archived.snapshotId);
    assert.ok(compactedRow?.compactedInlinePayloadDigests, "압축된 과거 행은 필드별 SHA-256 다이제스트를 보존해야 한다");
    for (const [field, digest] of Object.entries(compactedRow.compactedInlinePayloadDigests)) {
      assert.equal(compactedRow[field], undefined);
      assert.equal(digest, sha256(JSON.stringify(archived[field])));
    }
  }
});

test("compactSourceSnapshotsLedger는 잘못된 보존 개수(0 이하)를 fail closed로 거부한다", () => {
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: 0 }), /keepRecentPerSource/);
  assert.throws(() => compactSourceSnapshotsLedger([], { keepRecentPerSource: -1 }), /keepRecentPerSource/);
});
