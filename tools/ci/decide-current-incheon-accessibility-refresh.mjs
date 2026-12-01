#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { isMainModule } from "../lib/is-main-module.mjs";
import { parseIsoDurationMs } from "../lib/iso-duration.mjs";
import { deriveFreshnessExpiresAt } from "../datapack/freshness-policy.mjs";
import { validateLineage } from "../datapack/source-snapshot-policy.mjs";

const SOURCE_ID = "incheon-transit-accessibility";

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${label} is invalid JSON`);
  }
}

function requireInstant(value, label) {
  if (typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    throw new Error(`${label} is invalid`);
  }
  return Date.parse(value);
}

export async function decideCurrentIncheonAccessibilityRefresh({
  inventoryPath,
  ledgerPath,
  policyPath,
  now = new Date(),
} = {}) {
  const [inventoryBytes, ledgerBytes, policyBytes] = await Promise.all([
    readFile(path.resolve(inventoryPath)),
    readFile(path.resolve(ledgerPath)),
    readFile(path.resolve(policyPath)),
  ]);
  const inventory = parseJson(inventoryBytes, "source inventory");
  const ledger = parseJson(ledgerBytes, "source snapshots ledger");
  const policy = parseJson(policyBytes, "freshness policy");

  const sources = (inventory?.sources ?? []).filter(({ id }) => id === SOURCE_ID);
  if (sources.length !== 1 || sources[0].requiredForProductionPack !== true) {
    throw new Error(`${SOURCE_ID} source inventory entry is invalid`);
  }
  const source = sources[0];
  const registration = source.registrationEvidence;
  if (!registration || typeof registration.snapshotId !== "string" || typeof registration.capturedAt !== "string") {
    throw new Error(`${SOURCE_ID} registration evidence is invalid`);
  }

  const lineage = validateLineage(ledger);
  const headSnapshotId = lineage.headsBySource?.[SOURCE_ID];
  const head = ledger.find((entry) => entry?.sourceId === SOURCE_ID && entry.snapshotId === headSnapshotId);
  if (!head || head.snapshotId !== registration.snapshotId) {
    throw new Error(`${SOURCE_ID} ledger head does not match inventory registration`);
  }

  const derivedFreshUntil = deriveFreshnessExpiresAt({
    policy,
    sourceClassId: "static_accessibility_facility",
    basisAt: registration.capturedAt,
    evaluationAt: registration.capturedAt,
  });
  const freshUntilMillis = requireInstant(head.freshnessExpiresAt ?? derivedFreshUntil, "Incheon accessibility freshUntil");
  const alertBeforePackExpiry = policy?.monitoring?.alertBeforePackExpiry;
  const thresholdMs = parseIsoDurationMs(alertBeforePackExpiry, "freshness alert threshold");
  const currentMillis = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(currentMillis)) {
    throw new Error("decision time is invalid");
  }

  let state = "NOT_DUE";
  if (currentMillis >= freshUntilMillis) {
    state = "EXPIRED";
  } else if (currentMillis >= freshUntilMillis - thresholdMs) {
    state = "DUE";
  }
  return {
    state,
    sourceId: SOURCE_ID,
    currentSnapshotId: head.snapshotId,
    freshUntil: new Date(freshUntilMillis).toISOString(),
    alertBeforePackExpiry,
  };
}

export async function runCurrentIncheonAccessibilityRefreshDecision({
  inventoryPath,
  ledgerPath,
  policyPath,
  outputPath,
  githubOutputPath,
  now,
} = {}) {
  const result = await decideCurrentIncheonAccessibilityRefresh({
    inventoryPath,
    ledgerPath,
    policyPath,
    now,
  });
  const writes = [
    writeFile(path.resolve(outputPath), `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" }),
  ];
  if (githubOutputPath) {
    writes.push(writeFile(
      path.resolve(githubOutputPath),
      `state=${result.state}\ncurrent_snapshot_id=${result.currentSnapshotId}\nfresh_until=${result.freshUntil}\n`,
      { flag: "a" },
    ));
  }
  await Promise.all(writes);
  return result;
}

function parseArgs(argv) {
  const options = {};
  const allowed = new Set(["inventory", "ledger", "policy", "output", "github-output"]);
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!flag?.startsWith("--")) throw new Error("decision arguments are invalid");
    const name = flag.slice(2);
    if (!allowed.has(name) || options[name] !== undefined || index + 1 >= argv.length) {
      throw new Error("decision arguments are invalid");
    }
    options[name] = argv[index + 1];
  }
  for (const required of ["inventory", "ledger", "policy", "output"]) {
    if (typeof options[required] !== "string" || options[required] === "") {
      throw new Error("decision arguments are invalid");
    }
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    await runCurrentIncheonAccessibilityRefreshDecision({
      inventoryPath: options.inventory,
      ledgerPath: options.ledger,
      policyPath: options.policy,
      outputPath: options.output,
      githubOutputPath: options["github-output"],
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Incheon accessibility refresh decision failed");
    process.exitCode = 1;
  }
}
