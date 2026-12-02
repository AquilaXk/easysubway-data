import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  assert.doesNotMatch(yml, /\bsecrets\./u, "원장 컴팩션 워크플로는 외부 시크릿을 읽지 않는다");
  for (const block of yml.matchAll(/run:\s*\|\n([\s\S]*?)(?=\n      - |\n  [a-z]|$)/gu)) {
    assert.doesNotMatch(block[1], /\$\{\{\s*inputs\./u, "run 셸 블록에 workflow_dispatch inputs를 직접 삽입하지 않는다");
  }
  assert.match(yml, /node tools\/datapack\/compact-source-snapshots-ledger\.mjs/u);
  assert.match(yml, /--candidate tools\/datapack\/release\/candidate-build-spec\.json/u);
  assert.match(yml, /--archive "\$\{COMPACTION_ARCHIVE\}"/u);
  assert.match(yml, /\[\[ "\$\{remaining\}" == "0" \]\]/u);
  assert.match(yml, /node tools\/ci\/source-ledger-gate\.mjs/u);
  assert.match(yml, /node --test \\\n\s+tools\/datapack\/compact-source-snapshots-ledger\.test\.mjs \\\n\s+tools\/datapack\/source-snapshot-policy\.test\.mjs/u);
  assert.doesNotMatch(yml, /stage-contracts\.mjs/u, "원장 컴팩션은 외부 raw.githubusercontent.com fetch 없이 로컬 정책과 원장 테스트로 검증한다");
  assert.match(yml, /git add -- tools\/datapack\/release\/source-snapshots\.json/u);
  assert.match(yml, /\[\[ "\$\{changed\}" == "tools\/datapack\/release\/source-snapshots\.json" \]\]/u);
  assert.match(yml, /\[\[ "\$\(git rev-parse origin\/main\)" == "\$\{COMPACTION_MAIN_SHA\}" \]\]/u);
});
