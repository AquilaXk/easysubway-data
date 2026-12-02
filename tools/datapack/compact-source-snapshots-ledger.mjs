#!/usr/bin/env node
// Lineage-preserving compaction & archival tool for tools/datapack/release/source-snapshots.json.
// Strips heavy inline observation payloads ONLY from superseded historical entries outside the
// retention window while preserving:
//  1) Every active ledger head, every V2 successor head's immediate predecessor (head.previousSnapshotId),
//     every snapshotId pinned by candidate-build-spec.json, and at least the 2 most recent entries per source bit-for-bit,
//  2) The complete singly-linked lineage chain (validateLineage passes identically),
//  3) Cryptographic SHA-256 digests (compactedInlinePayloadDigests) for every stripped field,
//  4) Optional gzipped JSONL archive of full pre-compaction entries for auditability.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { isMainModule } from "../lib/is-main-module.mjs";
import { validateLineage } from "./source-snapshot-policy.mjs";

export const MIN_KEEP_RECENT_PER_SOURCE = 2;
export const DEFAULT_KEEP_RECENT_PER_SOURCE = 3;
export const COMPACTABLE_INLINE_FIELDS = Object.freeze([
  "publicStaticNetworkV2Observation",
  "routeMapLayoutArtifact",
  "providerRecordHashes",
]);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const SHA256_HEX = /^[0-9a-f]{64}$/u;

function snapshotEvidenceAtMs(entry) {
  const candidates = [
    entry?.retrievedAt,
    entry?.sourceUpdatedAt,
    entry?.capturedAt,
    entry?.rawReceipt?.storedAt,
  ].filter(Boolean);
  if (candidates.length === 0) {
    throw new Error(`HISTORICAL_ADMISSION_EVIDENCE_TIME_MISSING: ${String(entry?.snapshotId)}`);
  }
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const raw of candidates) {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      throw new Error(`HISTORICAL_ADMISSION_EVIDENCE_TIME_INVALID: ${String(entry?.snapshotId)}`);
    }
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

/**
 * Resolves the historical snapshot IDs bound by a committed admission artifact's
 * `candidate.sourceSetSha256` at `admission.observedAt` (including canonical
 * replacement predecessors) and fails closed if the ledger entries no longer hash
 * to `admission.candidate.sourceSetSha256`.
 */
export function collectHistoricalAdmissionPinnedIds(snapshots, { candidateBuildSpec, admission } = {}) {
  const observedAtRaw = admission?.observedAt;
  const observedAtMs = typeof observedAtRaw === "string" ? Date.parse(observedAtRaw) : Number.NaN;
  if (!Number.isFinite(observedAtMs) || new Date(observedAtMs).toISOString() !== observedAtRaw) {
    throw new Error("HISTORICAL_ADMISSION_OBSERVED_AT_INVALID");
  }
  const expectedHash = admission?.candidate?.sourceSetSha256;
  if (typeof expectedHash !== "string" || !SHA256_HEX.test(expectedHash)) {
    throw new Error("HISTORICAL_ADMISSION_SOURCE_SET_HASH_INVALID");
  }
  if (!Array.isArray(candidateBuildSpec?.sourceSnapshots) || candidateBuildSpec.sourceSnapshots.length === 0) {
    throw new Error("HISTORICAL_ADMISSION_CANDIDATE_SNAPSHOTS_INVALID");
  }

  const lineage = validateLineage(snapshots);
  const snapshotsById = new Map(snapshots.map((entry) => [entry.snapshotId, entry]));
  const entriesBySourceId = new Map();
  for (const entry of snapshots) {
    let list = entriesBySourceId.get(entry.sourceId);
    if (!list) {
      list = [];
      entriesBySourceId.set(entry.sourceId, list);
    }
    list.push(entry);
  }

  const selectedIds = new Set();
  for (const projection of candidateBuildSpec.sourceSnapshots) {
    const sourceChain = lineage.chainsBySource[projection.sourceId];
    if (!Array.isArray(sourceChain)) {
      throw new Error(`HISTORICAL_ADMISSION_SOURCE_CHAIN_MISSING: ${String(projection.sourceId)}`);
    }
    const selectedIndex = sourceChain.indexOf(projection.snapshotId);
    if (selectedIndex < 0) {
      throw new Error(`HISTORICAL_ADMISSION_SELECTED_HEAD_MISSING: ${String(projection.snapshotId)}`);
    }
    const migrationMarkers = sourceChain
      .slice(0, selectedIndex + 1)
      .map((snapshotId) => snapshotsById.get(snapshotId))
      .filter((entry) =>
        entry?.projectionMigration?.migrationKind === "CROSS_SOURCE_CANONICAL_REPLACEMENT"
        && snapshotEvidenceAtMs(entry) > observedAtMs);

    if (migrationMarkers.length > 1) {
      throw new Error(`HISTORICAL_ADMISSION_MIGRATION_AMBIGUOUS: ${String(projection.sourceId)}`);
    }
    if (migrationMarkers.length === 1) {
      const migration = migrationMarkers[0].projectionMigration;
      const predecessorEntries = (entriesBySourceId.get(migration.replacedSourceId) ?? []).filter(
        (entry) =>
          entry.snapshotId === migration.replacedSnapshotId
          && entry.rawSha256 === migration.replacedRawSha256
          && entry.schemaFingerprint === migration.replacedSchemaFingerprint
          && snapshotEvidenceAtMs(entry) <= observedAtMs,
      );
      if (predecessorEntries.length !== 1) {
        throw new Error(`HISTORICAL_ADMISSION_MIGRATION_PREDECESSOR_MISSING: ${String(migration.replacedSourceId)}`);
      }
      selectedIds.add(predecessorEntries[0].snapshotId);
      continue;
    }

    const eligible = (entriesBySourceId.get(projection.sourceId) ?? []).filter(
      (entry) => snapshotEvidenceAtMs(entry) <= observedAtMs,
    );
    if (eligible.length > 0) {
      selectedIds.add(eligible.at(-1).snapshotId);
    }
  }

  const historicalLedgerOrder = snapshots.filter(({ snapshotId }) => selectedIds.has(snapshotId));
  const actualHash = sha256(JSON.stringify(historicalLedgerOrder));
  if (actualHash !== expectedHash) {
    throw new Error(
      `HISTORICAL_ADMISSION_SOURCE_SET_HASH_MISMATCH: expected ${expectedHash}, got ${actualHash}`,
    );
  }
  return selectedIds;
}

/**
 * Collects the immediate predecessor snapshotId for every active source head carrying
 * `publicStaticNetworkV2Observation`. `verifyCurrentStaticNetworkSuccessorHeads`
 * requires intact V2 observations on both the head and `head.previousSnapshotId`.
 */
export function collectV2SuccessorPredecessorIds(snapshots, headsBySource) {
  const headIds = new Set(Object.values(headsBySource));
  const protectedPredecessors = new Set();
  for (const entry of snapshots) {
    if (
      headIds.has(entry.snapshotId)
      && entry.publicStaticNetworkV2Observation != null
      && typeof entry.previousSnapshotId === "string"
      && entry.previousSnapshotId.length > 0
    ) {
      protectedPredecessors.add(entry.previousSnapshotId);
    }
  }
  return protectedPredecessors;
}

/**
 * Compacts superseded historical entries in a source-snapshots ledger.
 * Active heads, V2 successor head predecessors, pinned snapshot IDs, and the most
 * recent `keepRecentPerSource` (>= 2) entries per source are preserved byte-for-byte.
 */
export function compactSourceSnapshotsLedger(snapshots, {
  keepRecentPerSource = DEFAULT_KEEP_RECENT_PER_SOURCE,
  pinnedSnapshotIds = [],
  compactFields = COMPACTABLE_INLINE_FIELDS,
} = {}) {
  if (!Number.isSafeInteger(keepRecentPerSource) || keepRecentPerSource < MIN_KEEP_RECENT_PER_SOURCE) {
    throw new RangeError(`keepRecentPerSource must be an integer >= ${MIN_KEEP_RECENT_PER_SOURCE}`);
  }
  const beforeLineage = validateLineage(snapshots);
  const protectedIds = new Set([
    ...Object.values(beforeLineage.headsBySource),
    ...collectV2SuccessorPredecessorIds(snapshots, beforeLineage.headsBySource),
    ...pinnedSnapshotIds,
  ]);
  for (const chain of Object.values(beforeLineage.chainsBySource)) {
    if (chain.length > 0) protectedIds.add(chain[0]);
    for (const id of chain.slice(-keepRecentPerSource)) {
      protectedIds.add(id);
    }
  }
  for (const entry of snapshots) {
    if (entry.previousSnapshotId == null || entry.rootSupersession != null) {
      protectedIds.add(entry.snapshotId);
    }
    if (typeof entry.rootSupersession?.supersededHeadSnapshotId === "string") {
      protectedIds.add(entry.rootSupersession.supersededHeadSnapshotId);
    }
  }

  const compactFieldSet = new Set(compactFields);
  const archivedEntries = [];
  const compacted = snapshots.map((entry) => {
    if (protectedIds.has(entry.snapshotId)) {
      return structuredClone(entry);
    }
    const strippedDigests = {};
    let strippedAny = false;
    const next = {};
    for (const [key, value] of Object.entries(entry)) {
      if (compactFieldSet.has(key) && value != null) {
        strippedDigests[key] = sha256(JSON.stringify(value));
        strippedAny = true;
      } else {
        next[key] = structuredClone(value);
      }
    }
    if (!strippedAny) {
      return structuredClone(entry);
    }
    archivedEntries.push(structuredClone(entry));
    next.compactedInlinePayloadDigests = {
      ...(entry.compactedInlinePayloadDigests ?? {}),
      ...strippedDigests,
    };
    return next;
  });

  const afterLineage = validateLineage(compacted);
  if (JSON.stringify(afterLineage.headsBySource) !== JSON.stringify(beforeLineage.headsBySource)
    || JSON.stringify(afterLineage.chainsBySource) !== JSON.stringify(beforeLineage.chainsBySource)) {
    throw new Error("LEDGER_COMPACTION_LINEAGE_DRIFT");
  }

  return {
    compacted,
    archivedEntries,
    stats: {
      totalEntries: snapshots.length,
      protectedEntries: protectedIds.size,
      compactedEntries: archivedEntries.length,
      beforeBytes: Buffer.byteLength(JSON.stringify(snapshots, null, 2)),
      afterBytes: Buffer.byteLength(JSON.stringify(compacted, null, 2)),
    },
  };
}

export function parseCompactLedgerArgs(argv) {
  const options = { keepRecent: DEFAULT_KEEP_RECENT_PER_SOURCE, check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--check") {
      options.check = true;
      continue;
    }
    if (!token?.startsWith("--") || index + 1 >= argv.length) {
      throw new Error("usage: compact-source-snapshots-ledger.mjs --ledger <json> [--candidate <json>] [--preserve-admission <json> ...] [--keep-recent <n>] [--output <json>] [--archive <jsonl.gz>] [--check]");
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    index += 1;
    if (key === "keep-recent") {
      if (!/^[1-9]\d*$/u.test(value)) {
        throw new RangeError(`--keep-recent must be a positive integer >= ${MIN_KEEP_RECENT_PER_SOURCE}`);
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < MIN_KEEP_RECENT_PER_SOURCE) {
        throw new RangeError(`--keep-recent must be a positive integer >= ${MIN_KEEP_RECENT_PER_SOURCE}`);
      }
      options.keepRecent = parsed;
    } else if (key === "preserve-admission") {
      options.preserveAdmissions ??= [];
      options.preserveAdmissions.push(value);
    } else if (["ledger", "candidate", "output", "archive"].includes(key)) {
      options[key] = value;
    } else {
      throw new Error(`unknown flag: --${key}`);
    }
  }
  if (!options.ledger) throw new Error("--ledger is required");
  if (options.preserveAdmissions && !options.candidate) {
    throw new Error("--preserve-admission requires --candidate");
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  try {
    const args = parseCompactLedgerArgs(process.argv.slice(2));
    const ledger = JSON.parse(await readFile(path.resolve(args.ledger), "utf8"));
    const candidateBuildSpec = args.candidate
      ? JSON.parse(await readFile(path.resolve(args.candidate), "utf8"))
      : null;
    const pinnedSnapshotIds = [...(candidateBuildSpec?.sourceSnapshotIds ?? [])];
    for (const admissionPath of args.preserveAdmissions ?? []) {
      const admission = JSON.parse(await readFile(path.resolve(admissionPath), "utf8"));
      for (const snapshotId of collectHistoricalAdmissionPinnedIds(ledger, { candidateBuildSpec, admission })) {
        pinnedSnapshotIds.push(snapshotId);
      }
    }
    const { compacted, archivedEntries, stats } = compactSourceSnapshotsLedger(ledger, {
      keepRecentPerSource: args.keepRecent,
      pinnedSnapshotIds,
    });
    if (!args.check) {
      if (args.archive && archivedEntries.length > 0) {
        const jsonl = `${archivedEntries.map((row) => JSON.stringify(row)).join("\n")}\n`;
        await writeFile(path.resolve(args.archive), gzipSync(Buffer.from(jsonl, "utf8"), { level: 9, mtime: 0 }));
      }
      if (args.output) {
        await writeFile(path.resolve(args.output), `${JSON.stringify(compacted, null, 2)}\n`);
      }
    }
    process.stdout.write(`${JSON.stringify(stats)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "ledger compaction failed");
    process.exitCode = 1;
  }
}
