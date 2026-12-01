#!/usr/bin/env node
// Two-phase runner (collect / publish / all) for ongoing Incheon accessibility refreshes.
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "../lib/is-main-module.mjs";
import { runIncheonAccessibilityCollector } from "./collect-incheon-accessibility.mjs";
import { publishIncheonAccessibilityRawArtifact } from "./publish-incheon-accessibility-raw.mjs";
import { registerCurrentIncheonAccessibilitySnapshot } from "./register-current-incheon-accessibility-snapshot.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SOURCE_ID = "incheon-transit-accessibility";
const TOPOLOGY_SOURCE_ID = "incheon-transit-station-info";
const INVENTORY_REL = "tools/datapack/source-inventory.json";
const OBSERVATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const PHASES = Object.freeze(["all", "collect", "publish"]);

function within(root, target) {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

export async function incheonObservationOutputRoot(observationName) {
  if (typeof observationName !== "string" || !OBSERVATION_NAME.test(observationName)) {
    throw new Error("Incheon observation directory name is invalid");
  }
  const base = path.join(os.tmpdir(), "easysubway-incheon-accessibility-refresh");
  await mkdir(base, { recursive: true, mode: 0o700 });
  return path.join(await realpath(base), observationName);
}

async function readCurrentTopologyPath(repositoryRoot) {
  const inventory = JSON.parse(await readFile(path.join(repositoryRoot, INVENTORY_REL), "utf8"));
  const matches = (inventory?.sources ?? []).filter(({ id }) => id === TOPOLOGY_SOURCE_ID);
  if (matches.length !== 1) throw new Error("current Incheon topology inventory entry is invalid");
  const rel = matches[0].topologyAdmissionEvidence?.snapshotPath;
  if (typeof rel !== "string" || !/^tools\/datapack\/sources\/incheon-transit-station-info-\d{8}\.json$/u.test(rel)) {
    throw new Error("current Incheon topology snapshotPath is invalid");
  }
  return path.join(repositoryRoot, rel);
}

async function assertExternalReceiptPath(repositoryRoot, receiptPath) {
  if (typeof receiptPath !== "string" || !path.isAbsolute(receiptPath)) {
    throw new Error("Incheon OCI receipt path must be absolute and external");
  }
  const resolved = path.resolve(receiptPath);
  const parent = path.dirname(resolved);
  const stat = await lstat(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Incheon OCI receipt parent directory is invalid");
  }
  const [realRepo, realParent] = await Promise.all([realpath(repositoryRoot), realpath(parent)]);
  if (within(realRepo, realParent)) {
    throw new Error("Incheon OCI receipt path must stay outside repository");
  }
  return resolved;
}

export async function runCurrentIncheonAccessibilityRefresh({
  observationName,
  receiptPath,
  repositoryRoot = ROOT,
  env = process.env,
  phase = "all",
  deps = {},
} = {}) {
  if (!PHASES.includes(phase)) {
    throw new Error("current Incheon accessibility refresh phase is invalid");
  }
  const root = path.resolve(repositoryRoot);
  const externalReceipt = await assertExternalReceiptPath(root, receiptPath);
  const operations = {
    observationRoot: incheonObservationOutputRoot,
    collect: runIncheonAccessibilityCollector,
    publish: publishIncheonAccessibilityRawArtifact,
    register: registerCurrentIncheonAccessibilitySnapshot,
    ...deps,
  };
  const outputRoot = await operations.observationRoot(observationName);
  let snapshotId;
  if (phase === "publish") {
    const manifest = JSON.parse(await readFile(path.join(outputRoot, "observation.json"), "utf8"));
    if (manifest?.artifactKind !== "incheon-accessibility-observation"
      || manifest.sourceId !== SOURCE_ID
      || typeof manifest.snapshotId !== "string") {
      throw new Error("collected Incheon accessibility observation is invalid");
    }
    snapshotId = manifest.snapshotId;
  } else {
    const topologyPath = await readCurrentTopologyPath(root);
    const snapshot = await operations.collect([
      "--download",
      "--topology-snapshot", topologyPath,
      "--observation-output", outputRoot,
    ]);
    if (snapshot?.sourceId !== SOURCE_ID || typeof snapshot.snapshotId !== "string") {
      throw new Error("collected Incheon accessibility snapshot is invalid");
    }
    snapshotId = snapshot.snapshotId;
    if (phase === "collect") {
      return { status: "COLLECTED", snapshotId };
    }
  }
  await operations.publish({
    observationRoot: outputRoot,
    receiptPath: externalReceipt,
    repositoryRoot: root,
    env,
  });
  const registration = await operations.register({
    repositoryRoot: root,
    observationRoot: outputRoot,
    receiptPath: externalReceipt,
  });
  const expectedOutputs = [
    `tools/datapack/sources/${snapshotId}.json`,
    INVENTORY_REL,
    "tools/datapack/release/source-snapshots.json",
  ];
  if (JSON.stringify(registration?.outputs) !== JSON.stringify(expectedOutputs)) {
    throw new Error("current Incheon accessibility refresh output allowlist mismatch");
  }
  return { status: "PASS", snapshotId, outputs: registration.outputs };
}

const USAGE = "usage: --observation-name <safe> --receipt <absolute external path> [--phase collect|publish]";

export function parseRefreshArguments(argv) {
  if (argv[0] !== "--observation-name" || argv[2] !== "--receipt") throw new Error(USAGE);
  const options = { observationName: argv[1], receiptPath: argv[3] };
  const rest = argv.slice(4);
  if (rest.length === 2 && rest[0] === "--phase" && ["collect", "publish"].includes(rest[1])) {
    options.phase = rest[1];
  } else if (rest.length !== 0) {
    throw new Error(USAGE);
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  try {
    const options = parseRefreshArguments(process.argv.slice(2));
    const result = await runCurrentIncheonAccessibilityRefresh(options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "current Incheon accessibility refresh failed");
    process.exitCode = 1;
  }
}
