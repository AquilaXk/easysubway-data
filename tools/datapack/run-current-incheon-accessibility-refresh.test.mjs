import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  parseRefreshArguments,
  runCurrentIncheonAccessibilityRefresh,
} from "./run-current-incheon-accessibility-refresh.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("parseRefreshArguments는 허용 인자와 --phase collect|publish만 받는다", () => {
  assert.deepEqual(
    parseRefreshArguments(["--observation-name", "refresh-1", "--receipt", "/tmp/r.json"]),
    { observationName: "refresh-1", receiptPath: "/tmp/r.json" },
  );
  assert.deepEqual(
    parseRefreshArguments(["--observation-name", "refresh-1", "--receipt", "/tmp/r.json", "--phase", "collect"]),
    { observationName: "refresh-1", receiptPath: "/tmp/r.json", phase: "collect" },
  );
  assert.throws(() => parseRefreshArguments(["--unknown"]), /usage:/);
  assert.throws(() => parseRefreshArguments(["--observation-name", "a", "--receipt", "/tmp/r.json", "--phase", "bad"]), /usage:/);
});

test("runCurrentIncheonAccessibilityRefresh는 collect와 publish 단계를 분리 실행하고 허용 출력 목록을 강제한다", async (t) => {
  const extDir = await mkdtemp(path.join(os.tmpdir(), "incheon-refresh-runner-"));
  t.after(() => rm(extDir, { recursive: true, force: true }));
  const obsDir = path.join(extDir, "obs");
  const receiptPath = path.join(extDir, "receipt.json");
  const snapshotId = "incheon-transit-accessibility-20261201T000000000Z";
  let published = 0;
  let registered = 0;

  const collectResult = await runCurrentIncheonAccessibilityRefresh({
    observationName: "refresh-42",
    receiptPath,
    repositoryRoot: ROOT,
    phase: "collect",
    deps: {
      observationRoot: async () => obsDir,
      collect: async (args) => {
        assert.ok(args.includes("--download"));
        assert.ok(args.includes("--observation-output"));
        await mkdir(obsDir, { recursive: true });
        await writeFile(path.join(obsDir, "observation.json"), JSON.stringify({
          artifactKind: "incheon-accessibility-observation",
          sourceId: "incheon-transit-accessibility",
          snapshotId,
        }));
        return { sourceId: "incheon-transit-accessibility", snapshotId };
      },
      publish: async () => { published += 1; },
      register: async () => { registered += 1; return { outputs: [] }; },
    },
  });
  assert.deepEqual(collectResult, { status: "COLLECTED", snapshotId });
  assert.equal(published, 0);
  assert.equal(registered, 0);

  const publishResult = await runCurrentIncheonAccessibilityRefresh({
    observationName: "refresh-42",
    receiptPath,
    repositoryRoot: ROOT,
    phase: "publish",
    deps: {
      observationRoot: async () => obsDir,
      publish: async () => { published += 1; },
      register: async () => {
        registered += 1;
        return {
          outputs: [
            `tools/datapack/sources/${snapshotId}.json`,
            "tools/datapack/source-inventory.json",
            "tools/datapack/release/source-snapshots.json",
          ],
        };
      },
    },
  });
  assert.equal(publishResult.status, "PASS");
  assert.equal(published, 1);
  assert.equal(registered, 1);

  await assert.rejects(
    runCurrentIncheonAccessibilityRefresh({
      observationName: "refresh-42",
      receiptPath: path.join(ROOT, "tools/datapack/receipt.json"),
      repositoryRoot: ROOT,
      phase: "collect",
    }),
    /must stay outside repository/,
  );
});
