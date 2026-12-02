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
      throw new Error("usage: compact-source-snapshots-ledger.mjs --ledger <json> [--candidate <json>] [--keep-recent <n>] [--output <json>] [--archive <jsonl.gz>] [--check]");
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
    } else if (["ledger", "candidate", "output", "archive"].includes(key)) {
      options[key] = value;
    } else {
      throw new Error(`unknown flag: --${key}`);
    }
  }
  if (!options.ledger) throw new Error("--ledger is required");
  return options;
}

if (isMainModule(import.meta.url)) {
  try {
    const args = parseCompactLedgerArgs(process.argv.slice(2));
    const ledger = JSON.parse(await readFile(path.resolve(args.ledger), "utf8"));
    const pinnedSnapshotIds = args.candidate
      ? (JSON.parse(await readFile(path.resolve(args.candidate), "utf8")).sourceSnapshotIds ?? [])
      : [];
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
