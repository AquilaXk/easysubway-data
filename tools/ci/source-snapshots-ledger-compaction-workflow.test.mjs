import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = path.join(root, ".github/workflows/source-snapshots-ledger-compaction.yml");

test("Source Snapshots Ledger Compaction 워크플로는 주간 스케줄·최소 권한·SHA 핀·멱등 재검증·원장 게이트·단일 파일 커밋을 강제한다", () => {
  const yml = readFileSync(workflowPath, "utf8");
  assert.match(yml, /\n  schedule:\n    # [^\n]*\n    - cron: "19 4 \* \* 0"\n/u);
  assert.match(yml, /\n  workflow_dispatch:\n/u);
  assert.match(yml, /\npermissions: \{\}\n/u);
  assert.match(yml, /\nconcurrency:\n  group: source-snapshots-ledger-compaction-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false\n/u);
  assert.match(yml, /\n    if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}\n/u);
  assert.match(yml, /\n          fetch-depth: 0\n          persist-credentials: false\n/u);
  assert.match(yml, /\n          node-version: "24\.19\.0"\n/u);
  const usesLines = [...yml.matchAll(/uses:\s*([^\s]+)/gu)].map((m) => m[1]);
  assert.ok(usesLines.length >= 3);
  for (const ref of usesLines) {
    assert.match(ref, /@[a-f0-9]{40}$/u, `외부 action은 40자 SHA로 고정해야 한다: ${ref}`);
  }
  assert.doesNotMatch(yml, /\bissues:\s*write\b|\bpull-requests:\s*write\b/u);
  assert.doesNotMatch(yml, /\bactions:\s*read\b/u, "원장 컴팩션 워크플로는 사용하지 않는 actions: read 권한을 요청하지 않는다");
  assert.match(yml, /\n    permissions:\n      contents: write\n    timeout-minutes:/u);
  assert.doesNotMatch(yml, /\bsecrets\./u, "원장 컴팩션 워크플로는 외부 시크릿을 읽지 않는다");
  for (const block of yml.matchAll(/run:\s*\|\n([\s\S]*?)(?=\n      - |\n  [a-z]|$)/gu)) {
    assert.doesNotMatch(block[1], /\$\{\{\s*inputs\./u, "run 셸 블록에 workflow_dispatch inputs를 직접 삽입하지 않는다");
  }
  const keepRecentPatternMatch = yml.match(/\[\[ "\$\{KEEP_RECENT\}" =~ (\^[^\s]+) \]\]/u);
  assert.ok(keepRecentPatternMatch, "keep_recent 입력은 정규식으로 2 이상 정수만 허용해야 한다");
  const keepRecentRegex = new RegExp(keepRecentPatternMatch[1], "u");
  for (const rejected of ["", "0", "1", "-2", "02", "2a", " 2"]) {
    assert.equal(keepRecentRegex.test(rejected), false, `keep_recent=${JSON.stringify(rejected)}는 거부되어야 한다`);
  }
  for (const accepted of ["2", "3", "9", "10", "25"]) {
    assert.equal(keepRecentRegex.test(accepted), true, `keep_recent=${JSON.stringify(accepted)}는 허용되어야 한다`);
  }
  assert.match(yml, /node tools\/datapack\/compact-source-snapshots-ledger\.mjs/u);
  assert.match(yml, /--candidate tools\/datapack\/release\/candidate-build-spec\.json/u);
  const preserveAdmissionMatches = [...yml.matchAll(/--preserve-admission tools\/datapack\/release\/facility-source-admission\.json/gu)];
  assert.equal(preserveAdmissionMatches.length, 3, "check·compact·recheck 모두 historical facility admission 보호 플래그를 전달해야 한다");
  assert.match(yml, /--archive "\$\{COMPACTION_ARCHIVE\}"/u);
  assert.match(yml, /\[\[ "\$\{remaining\}" == "0" \]\]/u);
  assert.match(yml, /verifyCurrentStaticNetworkSuccessorHeads/u, "압축 후 커밋·푸시 전에 V2 successor head 계보 검증을 실행해야 한다");
  assert.ok(
    yml.indexOf("verifyCurrentStaticNetworkSuccessorHeads") > yml.indexOf("--output tools/datapack/release/source-snapshots.json")
    && yml.indexOf("verifyCurrentStaticNetworkSuccessorHeads") < yml.indexOf("Commit and push compacted ledger"),
    "V2 successor head 검증은 원장 압축 직후, 커밋·푸시 단계 이전에 위치해야 한다",
  );
  assert.match(yml, /node tools\/ci\/source-ledger-gate\.mjs/u);
  const testInvocationMatch = yml.match(/node --test \\\n((?:\s+tools\/[^\s\\]+(?: \\\n|\n))+)/u);
  assert.ok(testInvocationMatch, "원장 컴팩션 워크플로는 압축 후 단위·계보 테스트를 실행해야 한다");
  const testPaths = [...testInvocationMatch[1].matchAll(/tools\/[^\s\\]+/gu)].map((match) => match[0]);
  assert.deepEqual(testPaths, [
    "tools/datapack/compact-source-snapshots-ledger.test.mjs",
    "tools/datapack/build-facility-source-admission.test.mjs",
    "tools/datapack/source-governance.test.mjs",
  ]);
  for (const relativeTestPath of testPaths) {
    assert.equal(existsSync(path.join(root, relativeTestPath)), true, `워크플로가 실행하는 테스트 파일이 실제로 존재해야 한다: ${relativeTestPath}`);
  }
  assert.doesNotMatch(yml, /stage-contracts\.mjs/u, "원장 컴팩션은 외부 raw.githubusercontent.com fetch 없이 로컬 정책과 원장 테스트로 검증한다");
  assert.match(yml, /git add -- tools\/datapack\/release\/source-snapshots\.json/u);
  assert.match(yml, /\[\[ "\$\{changed\}" == "tools\/datapack\/release\/source-snapshots\.json" \]\]/u);
  assert.match(yml, /\[\[ "\$\(git rev-parse origin\/main\)" == "\$\{COMPACTION_MAIN_SHA\}" \]\]/u);
});
