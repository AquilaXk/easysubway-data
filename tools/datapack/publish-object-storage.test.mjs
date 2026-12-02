import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import test from "node:test";

import {
  preauthenticatedObjectStorageClient,
  publishImmutableObjectPlan,
  requireCurrentCapitalLiveChainOciParBaseUrl,
} from "./publish-object-storage.mjs";
import { sha256 } from "../lib/hash.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const OCI_PAR = "https://objectstorage.ap-seoul-1.oraclecloud.com/p/redacted-token/n/axvym6vk8g7i/b/easysubway-datapacks/o/";

test("current live-chain은 exact OCI PAR만 허용하며 generic/AWS 경로를 거부한다", () => {
  for (const value of [
    "https://objectstorage.example.com/p/secret/n/axvym6vk8g7i/b/easysubway-datapacks/o/",
    "https://objectstorage.ap-seoul-1.oraclecloud.com/p/secret/n/wrong/b/easysubway-datapacks/o/",
    "https://objectstorage.ap-seoul-1.oraclecloud.com/p/secret/n/axvym6vk8g7i/b/wrong/o/",
    "https://s3.ap-seoul-1.oraclecloud.com/bucket/",
  ]) {
    assert.throws(() => requireCurrentCapitalLiveChainOciParBaseUrl({ EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL: value }), /exact Oracle Object Storage PAR/);
  }
  assert.doesNotThrow(() => requireCurrentCapitalLiveChainOciParBaseUrl({ EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL: OCI_PAR }));
});

test("current live-chain OCI 오류는 provider response에 반사된 PAR secret을 노출하지 않는다", async () => {
  const secret = "reflected-par-secret";
  let observed;
  const client = preauthenticatedObjectStorageClient(new URL(OCI_PAR), {
    includeErrorBody: false,
    requestImpl: async (input) => { observed = input; return { statusCode: 500, headers: {}, body: Buffer.from(`request /p/${secret}/ failed`) }; },
  });
  await assert.rejects(
    () => client.putObjectIfAbsent("safe/object.json", Buffer.from("x"), { sha256: "a".repeat(64), sizeBytes: 1 }),
    (error) => error instanceof Error && /HTTP 500/.test(error.message) && !error.message.includes(secret) && !error.message.includes("request /p/"),
  );
  assert.equal(observed.timeoutMs, 20_000);
  assert.equal(observed.maxResponseBytes, 64 * 1024 * 1024);
});

// 메모리 객체 저장소 mock: PUT 저장, HEAD/GET 응답. Cache-Control·meta-sha256 기록.
// preauth(opc-meta-sha256)·signed(x-amz-meta-sha256) 양쪽 메타 헤더 모두 저장하고 응답에 포함.
function startMockStorage() {
  const objects = new Map(); // key -> { body, sha256, cacheControl }
  const conditionalPutAttempts = new Map();
  const server = createServer((req, res) => {
    const key = decodeURIComponent(req.url.replace(/^\//, ""));
    if (req.method === "PUT") {
      if (req.headers["if-none-match"] === "*") {
        conditionalPutAttempts.set(key, (conditionalPutAttempts.get(key) ?? 0) + 1);
        if (objects.has(key)) {
          res.statusCode = 412;
          res.end();
          return;
        }
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        objects.set(key, {
          body,
          sha256: req.headers["opc-meta-sha256"] ?? req.headers["x-amz-meta-sha256"],
          cacheControl: req.headers["cache-control"],
        });
        res.statusCode = 200;
        res.end();
      });
      return;
    }
    const found = objects.get(key);
    if (!found) { res.statusCode = 404; res.end(); return; }
    if (found.cacheControl) res.setHeader("cache-control", found.cacheControl);
    res.setHeader("content-length", String(found.body.length));
    if (found.sha256) res.setHeader("x-amz-meta-sha256", found.sha256);
    res.statusCode = 200;
    res.end(req.method === "HEAD" ? undefined : found.body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      server, objects, conditionalPutAttempts, port: server.address().port,
    }));
  });
}

async function runPublish(planPath, root, baseUrl) {
  return execFileAsync("node", [
    path.join(REPO_ROOT, "tools/datapack/publish-object-storage.mjs"),
    "--plan", planPath, "--root", root,
  ], { env: { ...process.env, EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL: baseUrl } });
}

async function runPublishSigned(planPath, root, port) {
  const env = { ...process.env };
  delete env.EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL;
  env.EASYSUBWAY_OBJECT_STORAGE_ENDPOINT = `http://127.0.0.1:${port}`;
  env.EASYSUBWAY_DATAPACK_BUCKET = "testbucket";
  env.EASYSUBWAY_OBJECT_STORAGE_REGION = "us-east-1";
  env.EASYSUBWAY_OBJECT_STORAGE_ACCESS_KEY = "test";
  env.EASYSUBWAY_OBJECT_STORAGE_SECRET_KEY = "test";
  return execFileAsync("node", [
    path.join(REPO_ROOT, "tools/datapack/publish-object-storage.mjs"),
    "--plan", planPath, "--root", root,
  ], { env });
}

test("generic immutable bundle object는 conditional create와 full-byte GET 검증만 허용한다", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-immutable-bundle-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(path.join(workspace, "payload"));
  const bytes = Buffer.from("signed bundle payload bytes");
  await writeFile(path.join(workspace, "payload/topology.sqlite.zst"), bytes);
  const objectKey = `server-route-bundles/v1/${"a".repeat(64)}/payload/topology.sqlite.zst`;
  const step = {
    sourcePath: "payload/topology.sqlite.zst",
    objectKey,
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  };
  const plan = {
    steps: [
      { type: "put-immutable-bundle-object", ...step },
      { type: "verify-immutable-bundle-object", ...step },
    ],
  };
  const objects = new Map();
  let conditionalPuts = 0;
  let fullReads = 0;
  const client = {
    async putObjectIfAbsent(key, body) {
      conditionalPuts += 1;
      if (objects.has(key)) return false;
      objects.set(key, Buffer.from(body));
      return true;
    },
    async readObject(key) {
      fullReads += 1;
      return objects.has(key) ? { exists: true, body: Buffer.from(objects.get(key)) } : { exists: false };
    },
  };

  await publishImmutableObjectPlan({ plan, root: workspace, client });
  assert.equal(conditionalPuts, 1);
  assert.equal(fullReads, 1);
  assert.deepEqual(objects.get(objectKey), bytes);

  await publishImmutableObjectPlan({ plan, root: workspace, client });
  assert.equal(conditionalPuts, 2);
  assert.equal(fullReads, 3, "existing bytes are read once for collision proof and once for final verification");

  objects.set(objectKey, Buffer.from("collision"));
  await assert.rejects(
    () => publishImmutableObjectPlan({ plan, root: workspace, client }),
    /immutable violation/,
  );
});

test("OCI PAR immutable readback은 plan 크기만큼 응답 제한을 설정하고 불일치를 거부한다", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-immutable-readback-bound-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const sourceBytes = Buffer.from("x");
  await writeFile(path.join(workspace, "payload.json"), sourceBytes);
  const objectKey = `server-route-bundles/v1/${"b".repeat(64)}/payload.json`;
  const captured = [];
  const client = preauthenticatedObjectStorageClient(new URL(OCI_PAR), {
    requestImpl: async (input) => {
      captured.push(input);
      if (input.method === "PUT") return { statusCode: 412, headers: {}, body: Buffer.alloc(0) };
      return { statusCode: 200, headers: {}, body: Buffer.from("wrong") };
    },
  });

  await assert.rejects(
    () => publishImmutableObjectPlan({
      root: workspace,
      client,
      plan: { steps: [{
        type: "put-immutable-bundle-object",
        sourcePath: "payload.json",
        objectKey,
        sha256: sha256(sourceBytes),
        sizeBytes: sourceBytes.length,
      }] },
    }),
    /immutable violation/,
  );
  assert.equal(captured.at(-1).maxResponseBytes, sourceBytes.length);

  const retainedSizeBytes = 161 * 1024 * 1024;
  await assert.rejects(
    () => publishImmutableObjectPlan({
      root: workspace,
      client,
      plan: { steps: [{
        type: "verify-immutable-bundle-object",
        sourcePath: "payload.json",
        objectKey,
        sha256: sha256(sourceBytes),
        sizeBytes: retainedSizeBytes,
      }] },
    }),
    /uploaded checksum mismatch/,
  );
  assert.equal(captured.at(-1).maxResponseBytes, retainedSizeBytes);
});

test("generic immutable publisher는 주입된 OCI 환경으로 기본 client를 생성한다", async (t) => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-immutable-env-"));
  t.after(async () => {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
  });

  const bytes = Buffer.from("injected OCI environment");
  await writeFile(path.join(workspace, "raw.json"), bytes);
  const objectKey = `source-raw/test/20260821/${sha256(bytes)}.json`;
  const step = {
    objectKey,
    sourcePath: "raw.json",
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  };

  const plan = {
    steps: [
      { type: "put-immutable-bundle-object", ...step },
      { type: "verify-immutable-bundle-object", ...step },
    ],
  };
  const moduleUrl = new URL("./publish-object-storage.mjs", import.meta.url).href;
  const program = `
    const { publishImmutableObjectPlan } = await import(${JSON.stringify(moduleUrl)});
    await publishImmutableObjectPlan({
      root: process.env.TEST_ROOT,
      plan: JSON.parse(process.env.TEST_PLAN),
      env: JSON.parse(process.env.TEST_INJECTED_ENV),
    });
  `;
  await execFileAsync("node", ["--input-type=module", "--eval", program], {
    env: {
      PATH: process.env.PATH ?? "",
      TEST_ROOT: workspace,
      TEST_PLAN: JSON.stringify(plan),
      TEST_INJECTED_ENV: JSON.stringify({
        EASYSUBWAY_OBJECT_STORAGE_PREAUTH_BASE_URL: `http://127.0.0.1:${mock.port}`,
      }),
    },
  });

  assert.deepEqual(mock.objects.get(objectKey)?.body, bytes);
});

test("게시 실행기는 동일 sha의 releases 객체 재게시를 멱등 skip하고 상이 sha는 거부한다", async () => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-run-"));
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  try {
    await mkdir(path.join(workspace, "catalog"), { recursive: true });
    const manifestBytes = Buffer.from(JSON.stringify({ ok: 1 }));
    const bindingBytes = Buffer.from(JSON.stringify({ request: "request-2057" }));
    await writeFile(path.join(workspace, "catalog", "current.json"), manifestBytes);
    await writeFile(path.join(workspace, "catalog", "release-request-binding.json"), bindingBytes);
    const plan = {
      schemaVersion: 2,
      mode: "object-storage-preflight",
      manifestObjectKey: "catalog/current.json",
      steps: [
        { type: "put-release-manifest-object", sourcePath: "catalog/current.json",
          objectKey: "catalog/releases/5.json", sha256: sha256(manifestBytes),
          sizeBytes: manifestBytes.length, packCount: 1, immutable: true },
        { type: "verify-release-manifest-object", objectKey: "catalog/releases/5.json",
          sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1, immutable: true },
        { type: "put-release-request-binding-object", sourcePath: "catalog/release-request-binding.json",
          objectKey: `catalog/release-requests/${"a".repeat(64)}.json`, sha256: sha256(bindingBytes),
          sizeBytes: bindingBytes.length, immutable: true },
        { type: "verify-release-request-binding-object",
          objectKey: `catalog/release-requests/${"a".repeat(64)}.json`, sha256: sha256(bindingBytes),
          sizeBytes: bindingBytes.length, immutable: true },
        { type: "put-manifest-object", sourcePath: "catalog/current.json",
          objectKey: "catalog/current.json", sha256: sha256(manifestBytes),
          sizeBytes: manifestBytes.length, packCount: 1 },
        { type: "verify-manifest-object", objectKey: "catalog/current.json",
          sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1 },
      ],
    };
    const planPath = path.join(workspace, "plan.json");
    await writeFile(planPath, JSON.stringify(plan));

    // 1회차: 정상 게시.
    await runPublish(planPath, workspace, baseUrl);
    assert.ok(mock.objects.has("catalog/releases/5.json"));
    assert.ok(mock.objects.has(`catalog/release-requests/${"a".repeat(64)}.json`));

    // 2회차: 동일 바이트 재게시 → 멱등 성공(에러 없음).
    await runPublish(planPath, workspace, baseUrl);
    assert.equal(
      mock.conditionalPutAttempts.get(`catalog/release-requests/${"a".repeat(64)}.json`),
      2,
      "immutable binding은 매번 atomic conditional create를 사용해야 한다",
    );

    // 상이 바이트를 같은 seq로: releases/5.json에 다른 sha를 심어두고 재실행 → 거부.
    mock.objects.set("catalog/releases/5.json", { body: Buffer.from("different"), sha256: sha256(Buffer.from("different")), cacheControl: "public, max-age=31536000, immutable" });
    await assert.rejects(runPublish(planPath, workspace, baseUrl), /immutable violation/);
  } finally {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("signed 클라이언트는 releases 객체 불변 제약과 멱등 skip을 올바르게 수행한다", async () => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-signed-"));
  // signed mode에서 objectUrl은 /<bucket>/<key> 경로를 구성하므로
  // mock은 "testbucket/catalog/releases/5.json" 키로 저장한다.
  const BUCKET_KEY = "testbucket/catalog/releases/5.json";
  const BINDING_KEY = `testbucket/catalog/release-requests/${"a".repeat(64)}.json`;
  try {
    await mkdir(path.join(workspace, "catalog"), { recursive: true });
    const manifestBytes = Buffer.from(JSON.stringify({ signed: true }));
    const bindingBytes = Buffer.from(JSON.stringify({ request: "request-2057" }));
    await writeFile(path.join(workspace, "catalog", "current.json"), manifestBytes);
    await writeFile(path.join(workspace, "catalog", "release-request-binding.json"), bindingBytes);
    const plan = {
      schemaVersion: 2,
      mode: "object-storage-preflight",
      manifestObjectKey: "catalog/current.json",
      steps: [
        { type: "put-release-manifest-object", sourcePath: "catalog/current.json",
          objectKey: "catalog/releases/5.json", sha256: sha256(manifestBytes),
          sizeBytes: manifestBytes.length, packCount: 1, immutable: true },
        { type: "verify-release-manifest-object", objectKey: "catalog/releases/5.json",
          sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1, immutable: true },
        { type: "put-release-request-binding-object", sourcePath: "catalog/release-request-binding.json",
          objectKey: `catalog/release-requests/${"a".repeat(64)}.json`, sha256: sha256(bindingBytes),
          sizeBytes: bindingBytes.length, immutable: true },
        { type: "verify-release-request-binding-object",
          objectKey: `catalog/release-requests/${"a".repeat(64)}.json`, sha256: sha256(bindingBytes),
          sizeBytes: bindingBytes.length, immutable: true },
        { type: "put-manifest-object", sourcePath: "catalog/current.json",
          objectKey: "catalog/current.json", sha256: sha256(manifestBytes),
          sizeBytes: manifestBytes.length, packCount: 1 },
        { type: "verify-manifest-object", objectKey: "catalog/current.json",
          sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1 },
      ],
    };
    const planPath = path.join(workspace, "plan.json");
    await writeFile(planPath, JSON.stringify(plan));

    // 1회차: 정상 게시 — mock에 bucket 포함 경로로 저장.
    await runPublishSigned(planPath, workspace, mock.port);
    assert.ok(mock.objects.has(BUCKET_KEY), `mock에 ${BUCKET_KEY} 저장 확인`);
    assert.ok(mock.objects.has(BINDING_KEY), `mock에 ${BINDING_KEY} 저장 확인`);
    assert.equal(mock.objects.get(BUCKET_KEY).sha256, sha256(manifestBytes));

    // 2회차: 동일 sha → 멱등 skip (에러 없음).
    await runPublishSigned(planPath, workspace, mock.port);
    assert.equal(mock.conditionalPutAttempts.get(BINDING_KEY), 2);

    // metadata가 원래 checksum을 주장해도 실제 immutable binding body가 바뀌면 거부한다.
    mock.objects.set(BINDING_KEY, {
      body: Buffer.from(JSON.stringify({ request: "request-9999" })),
      sha256: sha256(bindingBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });
    await assert.rejects(runPublishSigned(planPath, workspace, mock.port), /immutable violation|checksum mismatch/);
    mock.objects.set(BINDING_KEY, {
      body: bindingBytes,
      sha256: sha256(bindingBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });

    // 상이 바이트를 같은 seq로 심은 뒤 재실행 → immutable violation 거부.
    const differentBytes = Buffer.from("completely-different-content");
    mock.objects.set(BUCKET_KEY, {
      body: differentBytes,
      sha256: sha256(differentBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });
    await assert.rejects(runPublishSigned(planPath, workspace, mock.port), /immutable violation/);
  } finally {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("OCI PAR raw source 객체는 조건부 생성 후 전체 바이트로 재검증한다", async () => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-source-raw-"));
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  const objectKey = `source-raw/kric-subway-timetable/20260809/${"d".repeat(64)}.json`;
  try {
    const rawBytes = Buffer.from(JSON.stringify({ artifactKind: "kric-line4-timetable-collection" }));
    await writeFile(path.join(workspace, "raw.json"), rawBytes);
    const step = {
      sourcePath: "raw.json",
      objectKey,
      sha256: sha256(rawBytes),
      sizeBytes: rawBytes.length,
      immutable: true,
    };
    const planPath = path.join(workspace, "plan.json");
    await writeFile(planPath, JSON.stringify({
      schemaVersion: 2,
      mode: "object-storage-preflight",
      steps: [
        { ...step, type: "put-source-raw-object" },
        { ...step, sourcePath: undefined, type: "verify-source-raw-object" },
      ],
    }));

    await runPublish(planPath, workspace, baseUrl);
    assert.deepEqual(mock.objects.get(objectKey)?.body, rawBytes);
    assert.equal(mock.conditionalPutAttempts.get(objectKey), 1);

    await runPublish(planPath, workspace, baseUrl);
    assert.equal(mock.conditionalPutAttempts.get(objectKey), 2);

    mock.objects.set(objectKey, {
      body: Buffer.from("different"),
      sha256: sha256(rawBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });
    await assert.rejects(runPublish(planPath, workspace, baseUrl), /immutable violation|checksum mismatch/);
  } finally {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("OCI raw source 객체는 exact bytes를 create-new로만 내려받는다", async () => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "fetch-source-raw-"));
  const outside = await mkdtemp(path.join(tmpdir(), "fetch-source-outside-"));
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  const objectKey = `source-raw/kric-subway-timetable/20260809/${"d".repeat(64)}.json`;
  const destinationPath = "download/kric.json";
  try {
    const rawBytes = Buffer.from(JSON.stringify({
      artifactKind: "kric-line4-timetable-collection",
      sourceSnapshotId: "kric-subway-timetable-line4-pilot-20260809",
    }));
    mock.objects.set(objectKey, {
      body: rawBytes,
      sha256: sha256(rawBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });
    await mkdir(path.join(workspace, "download"), { recursive: true });
    const planPath = path.join(workspace, "plan.json");
    const step = {
      type: "fetch-source-raw-object",
      objectKey,
      destinationPath,
      sha256: sha256(rawBytes),
      sizeBytes: rawBytes.length,
      immutable: true,
    };
    await writeFile(planPath, JSON.stringify({
      schemaVersion: 2,
      mode: "object-storage-preflight",
      steps: [step],
    }));

    await runPublish(planPath, workspace, baseUrl);
    assert.deepEqual(await readFile(path.join(workspace, destinationPath)), rawBytes);

    await assert.rejects(runPublish(planPath, workspace, baseUrl), /exist|create-new|EEXIST/i);
    assert.deepEqual(await readFile(path.join(workspace, destinationPath)), rawBytes);

    await symlink(outside, path.join(workspace, "download", "escape"), "dir");
    await writeFile(planPath, JSON.stringify({ schemaVersion: 2, mode: "object-storage-preflight",
      steps: [{ ...step, destinationPath: "download/escape/kric.json" }] }));
    await assert.rejects(runPublish(planPath, workspace, baseUrl), /symlink/);
    await assert.rejects(readFile(path.join(outside, "kric.json")), { code: "ENOENT" });

    const mismatchPath = "download/mismatch.json";
    mock.objects.set(objectKey, {
      body: Buffer.from("different"),
      sha256: sha256(rawBytes),
      cacheControl: "public, max-age=31536000, immutable",
    });
    await writeFile(planPath, JSON.stringify({
      schemaVersion: 2,
      mode: "object-storage-preflight",
      steps: [{ ...step, destinationPath: mismatchPath }],
    }));
    await assert.rejects(runPublish(planPath, workspace, baseUrl), /size mismatch|checksum mismatch/);
    await assert.rejects(readFile(path.join(workspace, mismatchPath)), { code: "ENOENT" });
  } finally {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("게시 실행기는 current=max-age=60, releases=immutable Cache-Control을 PUT에 부여한다", async () => {
  const mock = await startMockStorage();
  const workspace = await mkdtemp(path.join(tmpdir(), "publish-cc-"));
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  try {
    await mkdir(path.join(workspace, "catalog"), { recursive: true });
    const manifestBytes = Buffer.from(JSON.stringify({ ok: 2 }));
    await writeFile(path.join(workspace, "catalog", "current.json"), manifestBytes);
    const step = (type, objectKey) => ({ type, sourcePath: "catalog/current.json", objectKey,
      sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1, immutable: type.includes("release") });
    const plan = { schemaVersion: 2, mode: "object-storage-preflight", manifestObjectKey: "catalog/current.json",
      steps: [
        step("put-release-manifest-object", "catalog/releases/9.json"),
        { type: "verify-release-manifest-object", objectKey: "catalog/releases/9.json", sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1, immutable: true },
        step("put-manifest-object", "catalog/current.json"),
        { type: "verify-manifest-object", objectKey: "catalog/current.json", sha256: sha256(manifestBytes), sizeBytes: manifestBytes.length, packCount: 1 },
      ] };
    const planPath = path.join(workspace, "plan.json");
    await writeFile(planPath, JSON.stringify(plan));

    await runPublish(planPath, workspace, baseUrl);

    assert.equal(mock.objects.get("catalog/current.json").cacheControl, "public, max-age=60");
    assert.equal(mock.objects.get("catalog/releases/9.json").cacheControl, "public, max-age=31536000, immutable");
  } finally {
    mock.server.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("대용량 OCI PAR 요청은 크기 비례 제한 시간을 쓰고, 조기 412 응답 시 EPIPE 없이 false를 반환한다", async (t) => {
  const captured = [];
  const mockClient = preauthenticatedObjectStorageClient(new URL(OCI_PAR), {
    includeErrorBody: false,
    requestImpl: async (input) => {
      captured.push(input);
      return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
    },
  });
  const bigSize = 10 * 1024 * 1024;
  await mockClient.readObject("candidate-inputs/sha256/big", { maxResponseBytes: bigSize });
  assert.ok(captured[0].timeoutMs > 20_000, "10MB 읽기 요청은 20초보다 큰 제한 시간을 써야 한다");

  // 1) Expect: 100-continue 지원 서버가 412를 즉시 돌려주면 본문을 한 바이트도 보내지 않고 false를 돌려준다.
  let receivedBodyBytes = 0;
  let sawExpectContinue = false;
  const httpServer = createServer((req, res) => {
    req.on("data", (chunk) => { receivedBodyBytes += chunk.length; });
    req.on("end", () => {
      res.statusCode = 200;
      res.end();
    });
  });
  httpServer.on("checkContinue", (req, res) => {
    sawExpectContinue = req.headers.expect === "100-continue";
    if (req.headers["if-none-match"] === "*") {
      res.writeHead(412, { connection: "close", "content-length": "0" });
      res.end();
      return;
    }
    res.writeContinue();
    httpServer.emit("request", req, res);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => httpServer.close());

  const largePayload = Buffer.alloc(256 * 1024, 0x41);
  const httpClient = preauthenticatedObjectStorageClient(new URL(`http://127.0.0.1:${httpServer.address().port}/`), {
    includeErrorBody: false,
  });
  const created = await httpClient.putObjectIfAbsent("candidate-inputs/sha256/existing", largePayload, {
    sha256: sha256(largePayload),
    sizeBytes: largePayload.length,
  });
  assert.equal(created, false);
  assert.equal(sawExpectContinue, true);
  assert.equal(receivedBodyBytes, 0);

  // 2) 소용량 객체(50B)에 대한 GET 404가 OCI 190B JSON 오류 본문을 돌려줘도 크기 초과 오류가 아니라 { exists: false }여야 한다.
  //    반대로 200 OK가 maxResponseBytes를 넘거나 non-2xx 오류 본문이 64 KiB를 넘으면 fail-closed로 거부해야 한다.
  const oci404Body = JSON.stringify({
    code: "ObjectNotFound",
    message: `The object 'candidate-inputs/sha256/${"0".repeat(64)}' was not found in the bucket 'easysubway-datapacks'`,
  });
  const boundServer = createServer((req, res) => {
    if (req.url === "/small-missing") {
      res.writeHead(404, { "content-type": "application/json", "content-length": String(Buffer.byteLength(oci404Body)) });
      res.end(oci404Body);
      return;
    }
    if (req.url === "/small-oversized-200") {
      const oversize = Buffer.alloc(128, 0x78);
      res.writeHead(200, { "content-length": String(oversize.length) });
      res.end(oversize);
      return;
    }
    if (req.url === "/huge-error-404") {
      const huge = Buffer.alloc(70 * 1024, 0x65);
      res.writeHead(404, { "content-length": String(huge.length) });
      res.end(huge);
      return;
    }
    if (req.url === "/truncated-200") {
      res.writeHead(200, { "content-length": "10000" });
      res.write("partial");
      setTimeout(() => res.socket.destroy(), 20);
      return;
    }
    if (req.url?.startsWith("/ka-412-")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(412, { "content-length": "0" });
        res.end();
      });
      return;
    }
    if (req.url?.startsWith("/ka-500-")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(500, { "content-length": "0" });
        res.end();
      });
      return;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-length": "0" });
      res.end();
    });
  });
  await new Promise((resolve) => boundServer.listen(0, "127.0.0.1", resolve));
  t.after(() => boundServer.close());
  const boundClient = preauthenticatedObjectStorageClient(new URL(`http://127.0.0.1:${boundServer.address().port}/`), {
    includeErrorBody: false,
  });
  assert.deepEqual(await boundClient.readObject("small-missing", { maxResponseBytes: 50 }), { exists: false });
  await assert.rejects(
    () => boundClient.readObject("small-oversized-200", { maxResponseBytes: 50 }),
    /OCI PAR response exceeds bounded size/,
  );
  await assert.rejects(
    () => boundClient.readObject("huge-error-404", { maxResponseBytes: 50 }),
    /OCI PAR response exceeds bounded size/,
  );
  await assert.rejects(
    () => boundClient.readObject("truncated-200", { maxResponseBytes: 10_000 }),
    /aborted|truncated|ECONNRESET/u,
  );

  // 3) keep-alive 소켓에서 200/412/500 응답으로 15회 연속 PUT을 수행해도 소켓 error/close 리스너 누수 경고가 발생하지 않는다.
  const leakWarnings = [];
  const onWarning = (warning) => { leakWarnings.push(warning.message); };
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));
  const smallPut = Buffer.alloc(1024, 0x44);
  const mediumPut = Buffer.alloc(128 * 1024, 0x46);
  const smallStep = { sha256: sha256(smallPut), sizeBytes: smallPut.length };
  const mediumStep = { sha256: sha256(mediumPut), sizeBytes: mediumPut.length };
  for (let i = 0; i < 15; i += 1) {
    assert.equal(await boundClient.putObjectIfAbsent(`ka-${i}`, smallPut, smallStep), true);
    assert.equal(await boundClient.putObjectIfAbsent(`ka-412-small-${i}`, smallPut, smallStep), false);
    assert.equal(await boundClient.putObjectIfAbsent(`ka-412-medium-${i}`, mediumPut, mediumStep), false);
    await assert.rejects(
      () => boundClient.putObjectIfAbsent(`ka-500-small-${i}`, smallPut, smallStep),
      /conditional PUT failed with HTTP 500/,
    );
    await assert.rejects(
      () => boundClient.putObjectIfAbsent(`ka-500-medium-${i}`, mediumPut, mediumStep),
      /conditional PUT failed with HTTP 500/,
    );
  }
  assert.deepEqual(leakWarnings, [], "keep-alive 재사용 소켓에 리스너가 누적되면 안 된다");

  // 4) Expect: 100-continue를 무시하는 서버에서도 1초 대기 폴백 뒤 본문을 정상 전송한다.
  let noContinueBytes = 0;
  const noContinueServer = createServer();
  noContinueServer.on("checkContinue", (req, res) => {
    req.on("data", (chunk) => { noContinueBytes += chunk.length; });
    req.on("end", () => {
      res.writeHead(200, { "content-length": "0" });
      res.end();
    });
  });
  await new Promise((resolve) => noContinueServer.listen(0, "127.0.0.1", resolve));
  t.after(() => noContinueServer.close());
  const noContinueClient = preauthenticatedObjectStorageClient(
    new URL(`http://127.0.0.1:${noContinueServer.address().port}/`),
    { includeErrorBody: false },
  );
  const fallbackPayload = Buffer.alloc(128 * 1024, 0x45);
  assert.equal(
    await noContinueClient.putObjectIfAbsent("candidate-inputs/sha256/fallback", fallbackPayload, {
      sha256: sha256(fallbackPayload),
      sizeBytes: fallbackPayload.length,
    }),
    true,
  );
  assert.equal(noContinueBytes, fallbackPayload.length);

  // 5) 실제 TLS(TLSSocket) 서버가 100-continue 직후 즉시 412를 돌려주거나 본문 일부 수신 중 412+본문을 돌려주고 연결을 닫아도
  //    반복 호출에서 write ECONNRESET·미처리 TLSSocket EPIPE 예외 없이 모두 false로 정상 종료해야 한다.
  const certDir = await mkdtemp(path.join(tmpdir(), "publish-tls-epipe-"));
  t.after(() => rm(certDir, { recursive: true, force: true }));
  const keyPath = path.join(certDir, "key.pem");
  const certPath = path.join(certDir, "cert.pem");
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1",
  ]);
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const existingBody = Buffer.alloc(4 * 1024 * 1024, 0x42);
  const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
    if (req.url?.includes("/drop-missing")) {
      if (req.method === "GET") {
        res.writeHead(404, { "content-length": "0" });
        res.end();
        return;
      }
      req.once("data", () => req.socket.destroy());
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-length": String(existingBody.length) });
      res.end(existingBody);
      return;
    }
    if (req.url?.includes("/mid-")) {
      req.once("data", () => {
        const errBody = "{\"code\":\"IfNoneMatchFailed\",\"status\":412}";
        res.writeHead(412, { connection: "close", "content-length": String(Buffer.byteLength(errBody)) });
        res.end(errBody);
      });
      return;
    }
    res.writeHead(412, { connection: "close", "content-length": "0" });
    res.end();
  });
  await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => httpsServer.close());

  const moduleUrl = new URL("./publish-object-storage.mjs", import.meta.url).href;
  const probe = `
    import { preauthenticatedObjectStorageClient } from ${JSON.stringify(moduleUrl)};
    const body = Buffer.alloc(4 * 1024 * 1024, 0x42);
    const client = preauthenticatedObjectStorageClient(new URL(process.env.TEST_HTTPS_URL), { includeErrorBody: false });
    const immediateResults = [];
    const midUploadResults = [];
    for (let i = 0; i < 10; i += 1) {
      immediateResults.push(await client.putObjectIfAbsent("candidate-inputs/sha256/race-" + i, body, {
        sha256: "a".repeat(64),
        sizeBytes: body.length,
      }));
      midUploadResults.push(await client.putObjectIfAbsent("candidate-inputs/sha256/mid-" + i, body, {
        sha256: "a".repeat(64),
        sizeBytes: body.length,
      }));
    }
    let missingDropError = null;
    try {
      await client.putObjectIfAbsent("candidate-inputs/sha256/drop-missing", body, {
        sha256: "a".repeat(64),
        sizeBytes: body.length,
      });
    } catch (error) {
      missingDropError = error?.code ?? error?.message ?? "UNKNOWN";
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.stdout.write(JSON.stringify({ immediateResults, midUploadResults, missingDropError }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "--eval", probe], {
    env: {
      PATH: process.env.PATH ?? "",
      NODE_EXTRA_CA_CERTS: certPath,
      TEST_HTTPS_URL: `https://127.0.0.1:${httpsServer.address().port}/`,
    },
  });
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed.immediateResults, Array(10).fill(false));
  assert.deepEqual(parsed.midUploadResults, Array(10).fill(false));
  assert.match(String(parsed.missingDropError), /ECONNRESET|EPIPE/u, "객체가 실제로 없는 네트워크 단절은 fail-closed로 오류를 던져야 한다");
});
