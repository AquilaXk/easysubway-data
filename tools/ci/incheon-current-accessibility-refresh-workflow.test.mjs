import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = path.join(root, ".github/workflows/incheon-current-accessibility-refresh.yml");

test("Incheon current accessibility refresh workflow는 최소 권한·2단계 collect/publish·허용 3경로 커밋·실패 요약을 강제한다", () => {
  const yml = readFileSync(workflowPath, "utf8");
  assert.match(yml, /\n  schedule:\n    - cron: "37 \*\/2 \* \* \*"\n/u);
  assert.match(yml, /\n  workflow_dispatch:\n/u);
  assert.match(yml, /\npermissions: \{\}\n/u);
  assert.doesNotMatch(yml, /\bissues:\s*write\b|\bpull-requests:\s*write\b/u);
  assert.match(yml, /node tools\/ci\/decide-current-incheon-accessibility-refresh\.mjs/u);
  assert.match(yml, /node tools\/datapack\/run-current-incheon-accessibility-refresh\.mjs --observation-name "refresh-\$\{GITHUB_RUN_ID\}" --receipt "\$\{INCHEON_REFRESH_RECEIPT\}" --phase collect/u);
  assert.match(yml, /node tools\/datapack\/run-current-incheon-accessibility-refresh\.mjs --observation-name "refresh-\$\{GITHUB_RUN_ID\}" --receipt "\$\{INCHEON_REFRESH_RECEIPT\}" --phase publish/u);
  assert.doesNotMatch(yml, /DATA_GO_KR_SERVICE_KEY/u, "인천 접근성 파일데이터는 API 키 없이 공개 다운로드를 쓴다");
  assert.match(yml, /node tools\/ci\/report-refresh-failure\.mjs --workflow incheon-current-accessibility-refresh\.yml --repository "\$\{GITHUB_REPOSITORY\}" --run-id "\$\{GITHUB_RUN_ID\}"/u);
});
