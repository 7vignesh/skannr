/**
 * Frozen Gate 0 evaluation protocol loading and identity.
 *
 * The protocol file is the single source of truth for mode settings, budgets
 * and experiment-wide ceilings. Raw records pin its SHA-256 so replay can
 * detect a protocol drift instead of silently comparing records produced under
 * different rules.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { EvaluationProtocolSchema, type EvaluationMode, type EvaluationProtocol } from './schema';
import { DEFAULT_REVIEW_ROOT } from './corpus';
import type { EvaluationRecordMetadata } from './records';

export interface LoadedEvaluationProtocol {
  protocol: EvaluationProtocol;
  path: string;
  sha256: string;
}

export function evaluationProtocolPath(root: string = DEFAULT_REVIEW_ROOT): string {
  return path.join(root, 'protocol.json');
}

export function loadEvaluationProtocol(root: string = DEFAULT_REVIEW_ROOT): LoadedEvaluationProtocol {
  const file = evaluationProtocolPath(root);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = EvaluationProtocolSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`protocol.json is invalid:\n${details}`);
  }
  return {
    protocol: parsed.data,
    path: file,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

export function protocolMode(
  protocol: EvaluationProtocol,
  mode: EvaluationMode,
): EvaluationProtocol['modes'][number] {
  const found = protocol.modes.find((entry) => entry.mode === mode);
  if (!found) throw new Error(`protocol does not define mode ${mode}`);
  return found;
}

/** Build the pinned evaluation metadata for a record from the frozen protocol. */
export function evaluationMetadataFor(
  protocol: LoadedEvaluationProtocol,
  mode: EvaluationMode,
  execution: EvaluationRecordMetadata['execution'],
): EvaluationRecordMetadata {
  if (execution === 'live-provider' && !protocol.protocol.liveModelRunsAuthorized) {
    throw new Error('live-provider evaluation is not authorized by the frozen protocol');
  }
  const modeConfig = protocolMode(protocol.protocol, mode);
  return {
    mode,
    protocolId: protocol.protocol.protocolId,
    protocolSha256: protocol.sha256,
    execution,
    liveInference: execution === 'live-provider',
    budgets: { ...modeConfig.budgets },
    settings: { ...modeConfig.settings },
  };
}
