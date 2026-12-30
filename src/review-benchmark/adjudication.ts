/**
 * Human adjudication preparation for the blinded review benchmark.
 *
 * The queue is intentionally pending: it lists every case and its provisional
 * agent-adjudicated oracle labels for independent human sign-off. No entry may
 * claim human confirmation until a human reviewer records an independent
 * decision.
 */

import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { DEFAULT_REVIEW_ROOT, validateCorpus, type LoadedCase } from './corpus';
import { loadEvaluationProtocol, type LoadedEvaluationProtocol } from './protocol';
import {
  loadPendingAdjudicationQueue,
  PendingAdjudicationQueueSchema,
  type PendingAdjudicationItem,
  type PendingAdjudicationQueue,
} from './records';
import type { OracleDefect } from './schema';

export function pendingAdjudicationPath(root: string = DEFAULT_REVIEW_ROOT): string {
  return path.join(root, 'adjudication', 'pending.json');
}

export function buildPendingAdjudicationQueue(
  root: string = DEFAULT_REVIEW_ROOT,
  options: { protocol?: LoadedEvaluationProtocol; generatedAt?: string } = {},
): PendingAdjudicationQueue {
  const protocol = options.protocol ?? loadEvaluationProtocol(root);
  const validation = validateCorpus(root, { verifyPatches: false });
  if (validation.problems.length > 0) {
    throw new Error(`Corpus validation failed:\n${validation.problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  const items: PendingAdjudicationItem[] = validation.cases
    .map((loaded) => toPendingItem(loaded))
    .sort((a, b) => a.caseId.localeCompare(b.caseId));
  const queue: PendingAdjudicationQueue = {
    schemaVersion: 1,
    protocolId: protocol.protocol.protocolId,
    protocolSha256: protocol.sha256,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    status: 'pending-human-adjudication',
    humanConfirmationRequired: true,
    agentLabelsProvisional: true,
    items,
  };
  const parsed = PendingAdjudicationQueueSchema.safeParse(queue);
  if (!parsed.success) {
    throw new Error(`pending adjudication queue is invalid:\n${parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')}`);
  }
  return parsed.data;
}

function pendingDefect(defect: OracleDefect): PendingAdjudicationItem['defects'][number] {
  return {
    id: defect.id,
    title: defect.title,
    severity: defect.severity,
    causalFlaw: defect.causalFlaw,
    consequence: defect.consequence,
    locations: defect.locations.map((loc) => ({
      file: loc.file,
      lineStart: loc.lineStart,
      lineEnd: loc.lineEnd,
    })),
  };
}

function toPendingItem(loaded: LoadedCase): PendingAdjudicationItem {
  const { manifest, oracle } = loaded;
  return {
    caseId: manifest.id,
    reviewerId: manifest.reviewerId,
    split: manifest.split,
    title: manifest.title,
    verdict: oracle.verdict,
    changedPaths: [...manifest.changedPaths],
    requirements: [...manifest.requirements],
    defects: oracle.defects
      .map(pendingDefect)
      .sort((a, b) => a.id.localeCompare(b.id)),
    cleanRationale: oracle.clean?.rationale ?? null,
    curation: {
      adjudicatedBy: oracle.curation.adjudicatedBy,
      adjudicatedAt: oracle.curation.adjudicatedAt,
      method: oracle.curation.method,
      humanConfirmed: false,
    },
    status: 'pending-human-confirmation',
    humanConfirmed: false,
    independentReview: {
      reviewer: null,
      reviewedAt: null,
      decision: null,
      notes: null,
    },
  };
}

export function loadPendingAdjudicationQueueForRoot(
  root: string = DEFAULT_REVIEW_ROOT,
): PendingAdjudicationQueue {
  return loadPendingAdjudicationQueue(pendingAdjudicationPath(root));
}

/** Validate that the queue covers every corpus case and matches its provisional oracle. */
export function validatePendingAdjudicationQueue(
  root: string = DEFAULT_REVIEW_ROOT,
  options: {
    queue?: PendingAdjudicationQueue;
    protocol?: LoadedEvaluationProtocol;
  } = {},
): string[] {
  const resolvedRoot = path.resolve(root);
  const problems: string[] = [];
  const protocol = options.protocol ?? loadEvaluationProtocol(resolvedRoot);
  const validation = validateCorpus(resolvedRoot, { verifyPatches: false });
  problems.push(...validation.problems);
  const queue = options.queue ?? loadPendingAdjudicationQueueForRoot(resolvedRoot);

  if (queue.protocolId !== protocol.protocol.protocolId) {
    problems.push('adjudication queue protocolId does not match the frozen protocol');
  }
  if (queue.protocolSha256 !== protocol.sha256) {
    problems.push('adjudication queue protocolSha256 does not match the frozen protocol');
  }
  if (queue.status !== 'pending-human-adjudication' || !queue.humanConfirmationRequired || !queue.agentLabelsProvisional) {
    problems.push('adjudication queue must remain pending with agent labels provisional');
  }

  const byCase = new Map(validation.cases.map((loaded) => [loaded.manifest.id, loaded]));
  const seen = new Set<string>();
  for (const item of queue.items) {
    if (seen.has(item.caseId)) problems.push(`adjudication queue duplicates case ${item.caseId}`);
    seen.add(item.caseId);
    if (item.humanConfirmed !== false || item.curation.humanConfirmed !== false) {
      problems.push(`${item.caseId}: adjudication queue item must not claim human confirmation`);
    }
    if (item.status !== 'pending-human-confirmation') {
      problems.push(`${item.caseId}: adjudication queue item is not pending human confirmation`);
    }
    if (item.independentReview.reviewer !== null ||
        item.independentReview.reviewedAt !== null ||
        item.independentReview.decision !== null ||
        item.independentReview.notes !== null) {
      problems.push(`${item.caseId}: adjudication queue item records a human decision before sign-off`);
    }
    const loaded = byCase.get(item.caseId);
    if (!loaded) {
      problems.push(`adjudication queue references unknown case ${item.caseId}`);
      continue;
    }
    if (item.reviewerId !== loaded.manifest.reviewerId) {
      problems.push(`${item.caseId}: adjudication queue reviewerId does not match the manifest opaque id`);
    }
    if (item.split !== loaded.manifest.split) {
      problems.push(`${item.caseId}: adjudication queue split does not match the manifest`);
    }
    if (item.title !== loaded.manifest.title) {
      problems.push(`${item.caseId}: adjudication queue title does not match the manifest`);
    }
    if (!isDeepStrictEqual(item.changedPaths, loaded.manifest.changedPaths)) {
      problems.push(`${item.caseId}: adjudication queue changedPaths do not match the manifest`);
    }
    if (!isDeepStrictEqual(item.requirements, loaded.manifest.requirements)) {
      problems.push(`${item.caseId}: adjudication queue requirements do not match the manifest`);
    }
    if (item.verdict !== loaded.oracle.verdict) {
      problems.push(`${item.caseId}: adjudication queue verdict does not match the provisional oracle`);
    }
    const expectedDefectIds = loaded.oracle.defects.map((defect) => defect.id).sort();
    const actualDefectIds = item.defects.map((defect) => defect.id).sort();
    if (JSON.stringify(expectedDefectIds) !== JSON.stringify(actualDefectIds)) {
      problems.push(`${item.caseId}: adjudication queue defects do not match the provisional oracle`);
    } else {
      const expectedDefects = loaded.oracle.defects
        .map(pendingDefect)
        .sort((a, b) => a.id.localeCompare(b.id));
      const actualDefects = [...item.defects].sort((a, b) => a.id.localeCompare(b.id));
      if (!isDeepStrictEqual(actualDefects, expectedDefects)) {
        problems.push(`${item.caseId}: adjudication queue defect details do not match the provisional oracle`);
      }
    }
    const expectedRationale = loaded.oracle.clean?.rationale ?? null;
    if (item.cleanRationale !== expectedRationale) {
      problems.push(`${item.caseId}: adjudication queue clean rationale does not match the provisional oracle`);
    }
    if (item.curation.adjudicatedBy !== loaded.oracle.curation.adjudicatedBy ||
        item.curation.adjudicatedAt !== loaded.oracle.curation.adjudicatedAt ||
        item.curation.method !== loaded.oracle.curation.method) {
      problems.push(`${item.caseId}: adjudication queue curation metadata does not match the provisional oracle`);
    }
  }
  for (const caseId of byCase.keys()) {
    if (!seen.has(caseId)) problems.push(`adjudication queue is missing case ${caseId}`);
  }
  return problems;
}
