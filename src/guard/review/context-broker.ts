/**
 * R6.a (#128): snapshot-scoped read-only context broker.
 *
 * All requests are typed, read-only and answered exclusively from the captured
 * immutable ReviewSnapshot manifest and blobs (never the working tree, never a
 * shell or arbitrary command). Every path and line range is validated against
 * the snapshot, and hops/requests/bytes/time are bounded. Repeated requests are
 * detected without re-reading or re-charging, budget exhaustion keeps completed
 * results and records an exact unresolved inventory, and every request plus the
 * termination reason is recorded deterministically.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { z } from 'zod';
import { estimateTokens } from '../budgets';
import type { ReviewSnapshot, SnapshotMode } from './snapshot';
import { resolveSymbolReferences } from './symbol-references';

export const CONTEXT_BROKER_VERSION = 'r6-context-broker-v1' as const;

export const DEFAULT_CONTEXT_BROKER_LIMITS = {
  maxRequests: 32,
  maxHops: 2,
  maxBytes: 256 * 1024,
  timeoutMs: 2000,
} as const;

const SIDE_VALUES = ['old', 'new'] as const;
const TEST_PATH_RE = /(^|\/)(__tests__|tests?|spec)\//i;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/i;
const MAX_TEST_MATCHES_PER_FILE = 3;
const MAX_RETURNED_REFERENCES = 50;

const SideSchema = z.enum(SIDE_VALUES);

const RangeRequestSchema = z.object({
  kind: z.literal('range'),
  path: z.string().min(1),
  side: SideSchema.optional(),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
}).strict();

const SymbolRequestSchema = z.object({
  kind: z.literal('symbol'),
  path: z.string().min(1),
  symbol: z.string().min(1),
  side: SideSchema.optional(),
}).strict();

const ReferencesRequestSchema = z.object({
  kind: z.literal('references'),
  path: z.string().min(1),
  symbol: z.string().min(1),
  side: SideSchema.optional(),
}).strict();

const CounterpartRequestSchema = z.object({
  kind: z.literal('counterpart'),
  path: z.string().min(1),
  side: SideSchema.optional(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
}).strict();

const RelatedTestsRequestSchema = z.object({
  kind: z.literal('related_tests'),
  path: z.string().min(1),
  symbol: z.string().min(1).optional(),
  side: SideSchema.optional(),
}).strict();

/** Strict, typed request contract accepted by the broker. */
export const ContextBrokerRequestSchema = z.discriminatedUnion('kind', [
  RangeRequestSchema,
  SymbolRequestSchema,
  ReferencesRequestSchema,
  CounterpartRequestSchema,
  RelatedTestsRequestSchema,
]);

export type ContextBrokerRequest = z.infer<typeof ContextBrokerRequestSchema>;
export type ContextBrokerRequestKind = ContextBrokerRequest['kind'];

export type ContextBrokerReason =
  | 'invalid_request'
  | 'path_invalid'
  | 'path_out_of_scope'
  | 'path_not_in_manifest'
  | 'line_range_invalid'
  | 'unreadable'
  | 'symbol_not_found'
  | 'references_unresolved'
  | 'counterpart_unavailable'
  | 'no_related_tests'
  | 'request_budget'
  | 'byte_budget'
  | 'hop_budget'
  | 'time_budget'
  | 'aborted';

export interface ContextBrokerSpan {
  path: string;
  side: 'old' | 'new';
  digest: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  symbol?: string;
}

export interface ContextBrokerReferenceSpan extends ContextBrokerSpan {
  kind: string;
  provenance: 'resolved' | 'heuristic';
  targetId: string;
  callerSymbol?: string;
}

export interface ContextBrokerDefinition {
  id: string;
  file: string;
  symbol: string;
  qualifiedName: string;
  kind: string;
  side: 'old' | 'new';
  declarations: ContextBrokerSpan[];
}

export interface ContextBrokerCounterpart {
  fromSide: 'old' | 'new';
  side: 'old' | 'new';
  path: string;
  exists: boolean;
  digest?: string;
  lineStart: number;
  lineEnd: number;
  lineCount: number;
  excerpt: string;
}

export interface ContextBrokerTestMatch extends ContextBrokerSpan {
  provenance: 'resolved' | 'heuristic';
  reason: string;
}

export interface ContextBrokerResult {
  id: string;
  requestIndex: number;
  request: ContextBrokerRequest;
  hop: number;
  status: 'resolved' | 'unresolved';
  repeated: boolean;
  bytes: number;
  reason?: ContextBrokerReason;
  detail?: string;
  span?: ContextBrokerSpan;
  definitions?: ContextBrokerDefinition[];
  references?: ContextBrokerReferenceSpan[];
  counterpart?: ContextBrokerCounterpart;
  tests?: ContextBrokerTestMatch[];
}

export interface ContextBrokerRequestRecord {
  index: number;
  requestId: string;
  kind: ContextBrokerRequestKind | 'invalid';
  target: {
    path?: string;
    symbol?: string;
    side?: 'old' | 'new';
    lineStart?: number;
    lineEnd?: number;
  };
  hop: number;
  status: 'resolved' | 'unresolved';
  repeated: boolean;
  bytes: number;
  resultId?: string;
  reason?: ContextBrokerReason;
  detail?: string;
}

export interface ContextBrokerUnresolved {
  index: number;
  requestId: string;
  kind: ContextBrokerRequestKind | 'invalid';
  target: string;
  hop: number;
  reason: ContextBrokerReason;
  detail: string;
  path?: string;
  symbol?: string;
  line?: number;
}

export interface ContextBrokerRepeatedRequest {
  index: number;
  firstIndex: number;
  requestId: string;
  kind: ContextBrokerRequestKind;
  target: string;
}

export type ContextBrokerTerminationReason =
  | 'complete'
  | 'request_budget'
  | 'byte_budget'
  | 'hop_budget'
  | 'time_budget'
  | 'aborted';

export interface ContextBrokerInventory {
  version: typeof CONTEXT_BROKER_VERSION;
  snapshot: {
    manifestDigest: string;
    mode: SnapshotMode;
  };
  limits: {
    maxRequests: number;
    maxHops: number;
    maxBytes: number;
    timeoutMs: number;
  };
  usage: {
    requests: number;
    bytes: number;
    elapsedMs: number;
    maxHopObserved: number;
  };
  requests: ContextBrokerRequestRecord[];
  results: ContextBrokerResult[];
  unresolved: ContextBrokerUnresolved[];
  repeatedRequests: ContextBrokerRepeatedRequest[];
  termination: {
    reason: ContextBrokerTerminationReason;
    detail: string;
  };
}

export interface ContextBrokerOptions {
  maxRequests?: number;
  maxHops?: number;
  maxBytes?: number;
  timeoutMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  includeFile?: (relFile: string) => boolean;
  maxIndexFiles?: number;
  maxIndexBytes?: number;
  maxReferences?: number;
  maxTestFiles?: number;
}

interface ResolvedBrokerRequest {
  request: ContextBrokerRequest;
  key: string;
  target: ContextBrokerRequestRecord['target'];
  targetLabel: string;
}

interface ExecutionDraft {
  status: 'resolved' | 'unresolved';
  bytes?: number;
  reason?: ContextBrokerReason;
  detail?: string;
  span?: ContextBrokerSpan;
  definitions?: ContextBrokerDefinition[];
  references?: ContextBrokerReferenceSpan[];
  counterpart?: ContextBrokerCounterpart;
  tests?: ContextBrokerTestMatch[];
  internalUnresolved?: Array<{ reason: string; detail: string; path?: string; symbol?: string; line?: number }>;
}

function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isTestPath(relPath: string): boolean {
  const clean = normalizeRel(relPath);
  return TEST_PATH_RE.test(clean) || TEST_FILE_RE.test(clean);
}

function containsWord(text: string, word: string): boolean {
  if (word.length < 2) return false;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w$])${escaped}(?![\\w$])`).test(text);
}

function linesOf(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

function excerptOf(lines: string[], lineStart: number, lineEnd: number): string {
  return lines.slice(lineStart - 1, lineEnd).join('\n');
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isSafeRelativePath(rawPath: string): string | null {
  const normalized = normalizeRel(rawPath);
  if (!normalized || normalized.includes('\0')) return null;
  if (normalized.startsWith('~')) return null;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return normalized;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid context broker limit ${name}: expected a positive integer, got ${value}.`);
  }
  return value;
}

function nonNegativeInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid context broker limit ${name}: expected a non-negative integer, got ${value}.`);
  }
  return value;
}

/**
 * Snapshot-only broker for bounded, typed context retrieval. It never reads the
 * working tree and never executes shell commands; unsupported request kinds
 * are rejected by the strict schema.
 */
export class ContextBroker {
  private readonly snapshot: ReviewSnapshot;
  private readonly maxRequests: number;
  private readonly maxHops: number;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly signal?: AbortSignal;
  private readonly includeFile?: (relFile: string) => boolean;
  private readonly maxIndexFiles: number;
  private readonly maxIndexBytes: number;
  private readonly maxReferences: number;
  private readonly maxTestFiles: number;

  private readonly startTime: number;
  private requestsUsed = 0;
  private bytesUsed = 0;
  private maxHopObserved = 0;
  private readonly requestRecords: ContextBrokerRequestRecord[] = [];
  private readonly results: ContextBrokerResult[] = [];
  private readonly unresolved: ContextBrokerUnresolved[] = [];
  private readonly repeated: ContextBrokerRepeatedRequest[] = [];
  private readonly resultByKey = new Map<string, { result: ContextBrokerResult; index: number }>();
  private terminated?: { reason: Exclude<ContextBrokerTerminationReason, 'complete'>; detail: string };

  constructor(snapshot: ReviewSnapshot, options: ContextBrokerOptions = {}) {
    this.snapshot = snapshot;
    this.maxRequests = positiveInt(
      options.maxRequests ?? DEFAULT_CONTEXT_BROKER_LIMITS.maxRequests,
      'maxRequests',
    );
    this.maxHops = nonNegativeInt(
      options.maxHops ?? DEFAULT_CONTEXT_BROKER_LIMITS.maxHops,
      'maxHops',
    );
    this.maxBytes = positiveInt(
      options.maxBytes ?? DEFAULT_CONTEXT_BROKER_LIMITS.maxBytes,
      'maxBytes',
    );
    this.timeoutMs = positiveInt(
      options.timeoutMs ?? DEFAULT_CONTEXT_BROKER_LIMITS.timeoutMs,
      'timeoutMs',
    );
    this.now = options.now ?? (() => Date.now());
    this.signal = options.signal;
    this.includeFile = options.includeFile;
    this.maxIndexFiles = positiveInt(options.maxIndexFiles ?? 200, 'maxIndexFiles');
    this.maxIndexBytes = positiveInt(options.maxIndexBytes ?? 2 * 1024 * 1024, 'maxIndexBytes');
    this.maxReferences = positiveInt(options.maxReferences ?? MAX_RETURNED_REFERENCES, 'maxReferences');
    this.maxTestFiles = positiveInt(options.maxTestFiles ?? 100, 'maxTestFiles');
    this.startTime = this.now();
  }

  /** Execute one typed request. Never throws for invalid or out-of-scope input. */
  request(raw: unknown, options: { hop?: number; signal?: AbortSignal } = {}): ContextBrokerResult {
    const { result } = this.executeOne(raw, options);
    return result;
  }

  /** Execute a batch of requests (optionally with per-call hop wrappers). */
  requestBatch(calls: unknown, defaultHop = 0): ContextBrokerResult[] {
    if (!Array.isArray(calls)) {
      return [this.request(calls, { hop: defaultHop })];
    }
    return calls.map((call) => {
      if (
        call
        && typeof call === 'object'
        && !Array.isArray(call)
        && 'request' in (call as Record<string, unknown>)
        && !('kind' in (call as Record<string, unknown>))
      ) {
        const wrapper = call as { request: unknown; hop?: number; signal?: AbortSignal };
        return this.request(wrapper.request, {
          hop: wrapper.hop ?? defaultHop,
          ...(wrapper.signal ? { signal: wrapper.signal } : {}),
        });
      }
      return this.request(call, { hop: defaultHop });
    });
  }

  /** Deterministic inventory of requests, retained results, unresolved items and termination. */
  inventory(): ContextBrokerInventory {
    const requests = this.requestRecords.map((record) => ({
      ...record,
      target: { ...record.target },
    }));
    const results = this.results.map((result) => cloneResult(result));
    const unresolved = this.unresolved.map((item) => ({ ...item }));
    const repeatedRequests = this.repeated.map((item) => ({ ...item }));
    const elapsedMs = Math.max(0, this.now() - this.startTime);
    const termination = this.terminated
      ? { ...this.terminated }
      : {
          reason: 'complete' as const,
          detail: requests.length === 0
            ? 'No context requests were made.'
            : `Processed ${this.requestsUsed} request(s) within limits; ${unresolved.length} unresolved.`,
        };
    return {
      version: CONTEXT_BROKER_VERSION,
      snapshot: {
        manifestDigest: this.snapshot.identity.manifestDigest,
        mode: this.snapshot.mode,
      },
      limits: {
        maxRequests: this.maxRequests,
        maxHops: this.maxHops,
        maxBytes: this.maxBytes,
        timeoutMs: this.timeoutMs,
      },
      usage: {
        requests: this.requestsUsed,
        bytes: this.bytesUsed,
        elapsedMs,
        maxHopObserved: this.maxHopObserved,
      },
      requests,
      results,
      unresolved,
      repeatedRequests,
      termination,
    };
  }

  private executeOne(
    raw: unknown,
    options: { hop?: number; signal?: AbortSignal },
  ): { result: ContextBrokerResult; record: ContextBrokerRequestRecord } {
    const index = this.requestRecords.length;
    const hop = options.hop ?? 0;
    if (Number.isInteger(hop) && hop >= 0) {
      this.maxHopObserved = Math.max(this.maxHopObserved, hop);
    }
    const parsed = ContextBrokerRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = `Invalid context request schema: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`;
      return this.recordUnresolved(index, {
        kind: 'invalid',
        requestId: `invalid-${index}`,
        request: { kind: 'range' } as unknown as ContextBrokerRequest,
        target: {},
        targetLabel: '(invalid request)',
        hop,
        reason: 'invalid_request',
        detail,
      });
    }

    const resolved = this.resolveRequest(parsed.data, index);
    const requestId = `ctx-${sha256(resolved.key).slice(0, 16)}`;

    if (!Number.isInteger(hop) || hop < 0) {
      return this.recordUnresolved(index, {
        ...resolved,
        requestId: `invalid-${index}`,
        kind: 'invalid',
        hop,
        reason: 'invalid_request',
        detail: `Invalid context hop ${String(hop)}: expected a non-negative integer.`,
      });
    }
    if (hop > this.maxHops) {
      const detail = `Request hop ${hop} exceeds maxHops ${this.maxHops}.`;
      this.terminate('hop_budget', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'hop_budget',
        detail,
      });
    }

    const duplicate = this.resultByKey.get(resolved.key);
    if (duplicate) {
      const repeatedResult: ContextBrokerResult = {
        ...cloneResult(duplicate.result),
        requestIndex: index,
        repeated: true,
      };
      this.repeated.push({
        index,
        firstIndex: duplicate.index,
        requestId,
        kind: resolved.request.kind,
        target: resolved.targetLabel,
      });
      const record: ContextBrokerRequestRecord = {
        index,
        requestId,
        kind: resolved.request.kind,
        target: { ...resolved.target },
        hop,
        status: repeatedResult.status,
        repeated: true,
        bytes: 0,
        ...(repeatedResult.status === 'resolved' ? { resultId: repeatedResult.id } : {}),
        ...(repeatedResult.reason ? { reason: repeatedResult.reason } : {}),
        ...(repeatedResult.detail ? { detail: repeatedResult.detail } : {}),
      };
      this.requestRecords.push(record);
      return { result: repeatedResult, record };
    }

    if (this.signal?.aborted || options.signal?.aborted) {
      const detail = 'Context broker request was aborted.';
      this.terminate('aborted', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'aborted',
        detail,
      });
    }
    if (this.terminated) {
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: this.terminated.reason,
        detail: `Broker already terminated (${this.terminated.reason}): ${this.terminated.detail}`,
      });
    }
    if (this.now() - this.startTime >= this.timeoutMs) {
      const detail = `Context broker timed out after ${this.timeoutMs}ms.`;
      this.terminate('time_budget', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'time_budget',
        detail,
      });
    }
    if (this.requestsUsed + 1 > this.maxRequests) {
      const detail = `Context broker request ${this.requestsUsed + 1} would exceed maxRequests ${this.maxRequests}.`;
      this.terminate('request_budget', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'request_budget',
        detail,
      });
    }

    this.requestsUsed += 1;
    const execution = this.executeRequest(resolved.request);
    if (this.now() - this.startTime >= this.timeoutMs) {
      const detail = `Context broker timed out after ${this.timeoutMs}ms.`;
      this.terminate('time_budget', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'time_budget',
        detail,
      });
    }
    if (execution.status === 'unresolved') {
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: execution.reason ?? 'unreadable',
        detail: execution.detail ?? 'Context request was unresolved.',
      });
    }

    const bytes = execution.bytes ?? 0;
    if (this.bytesUsed + bytes > this.maxBytes) {
      const detail = `Context broker byte budget exceeded: request needs ${bytes} byte(s), ` +
        `${this.bytesUsed} used, maxBytes ${this.maxBytes}.`;
      this.terminate('byte_budget', detail);
      return this.recordUnresolved(index, {
        ...resolved,
        requestId,
        hop,
        reason: 'byte_budget',
        detail,
      });
    }
    this.bytesUsed += bytes;

    const resultId = requestId;
    const result: ContextBrokerResult = {
      id: resultId,
      requestIndex: index,
      request: resolved.request,
      hop,
      status: 'resolved',
      repeated: false,
      bytes,
      ...(execution.span ? { span: execution.span } : {}),
      ...(execution.definitions ? { definitions: execution.definitions } : {}),
      ...(execution.references ? { references: execution.references } : {}),
      ...(execution.counterpart ? { counterpart: execution.counterpart } : {}),
      ...(execution.tests ? { tests: execution.tests } : {}),
    };
    this.results.push(result);
    this.resultByKey.set(resolved.key, { result, index });
    const record: ContextBrokerRequestRecord = {
      index,
      requestId,
      kind: resolved.request.kind,
      target: { ...resolved.target },
      hop,
      status: 'resolved',
      repeated: false,
      bytes,
      resultId,
    };
    this.requestRecords.push(record);
    return { result, record };
  }

  private resolveRequest(request: ContextBrokerRequest, _index: number): ResolvedBrokerRequest {
    if (request.kind === 'range') {
      const side = request.side ?? 'new';
      const clean = normalizeRel(request.path);
      const key = JSON.stringify(['range', clean, side, request.lineStart, request.lineEnd]);
      return {
        request: { ...request, path: clean, side },
        key,
        target: { path: request.path, side, lineStart: request.lineStart, lineEnd: request.lineEnd },
        targetLabel: `${clean}:${request.lineStart}-${request.lineEnd} (${side})`,
      };
    }
    if (request.kind === 'symbol') {
      const side = request.side ?? 'new';
      const clean = normalizeRel(request.path);
      const key = JSON.stringify(['symbol', clean, side, request.symbol]);
      return {
        request: { ...request, path: clean, side },
        key,
        target: { path: request.path, side, symbol: request.symbol },
        targetLabel: `${clean}::${request.symbol} (${side})`,
      };
    }
    if (request.kind === 'references') {
      const side = request.side ?? 'new';
      const clean = normalizeRel(request.path);
      const key = JSON.stringify(['references', clean, side, request.symbol]);
      return {
        request: { ...request, path: clean, side },
        key,
        target: { path: request.path, side, symbol: request.symbol },
        targetLabel: `${clean}::${request.symbol} (${side})`,
      };
    }
    if (request.kind === 'counterpart') {
      const side = request.side ?? 'new';
      const clean = normalizeRel(request.path);
      const key = JSON.stringify([
        'counterpart', clean, side, request.lineStart ?? null, request.lineEnd ?? null,
      ]);
      return {
        request: { ...request, path: clean, side },
        key,
        target: {
          path: request.path,
          side,
          ...(request.lineStart !== undefined ? { lineStart: request.lineStart } : {}),
          ...(request.lineEnd !== undefined ? { lineEnd: request.lineEnd } : {}),
        },
        targetLabel: `${clean} (${side})`,
      };
    }
    const side = request.side ?? 'new';
    const clean = normalizeRel(request.path);
    const key = JSON.stringify(['related_tests', clean, side, request.symbol ?? null]);
    return {
      request: { ...request, path: clean, side },
      key,
      target: {
        path: request.path,
        side,
        ...(request.symbol ? { symbol: request.symbol } : {}),
      },
      targetLabel: `${clean}${request.symbol ? `::${request.symbol}` : ''} related tests (${side})`,
    };
  }

  private terminate(reason: Exclude<ContextBrokerTerminationReason, 'complete'>, detail: string): void {
    if (!this.terminated) this.terminated = { reason, detail };
  }

  private recordUnresolved(
    index: number,
    input: {
      request: ContextBrokerRequest;
      key?: string;
      target: ContextBrokerRequestRecord['target'];
      targetLabel: string;
      requestId: string;
      hop: number;
      reason: ContextBrokerReason;
      detail: string;
      kind?: ContextBrokerRequestRecord['kind'];
    },
  ): { result: ContextBrokerResult; record: ContextBrokerRequestRecord } {
    const kind = input.kind ?? input.request.kind;
    const result: ContextBrokerResult = {
      id: input.requestId,
      requestIndex: index,
      request: input.request,
      hop: input.hop,
      status: 'unresolved',
      repeated: false,
      bytes: 0,
      reason: input.reason,
      detail: input.detail,
    };
    const record: ContextBrokerRequestRecord = {
      index,
      requestId: input.requestId,
      kind,
      target: { ...input.target },
      hop: input.hop,
      status: 'unresolved',
      repeated: false,
      bytes: 0,
      reason: input.reason,
      detail: input.detail,
    };
    this.requestRecords.push(record);
    this.unresolved.push({
      index,
      requestId: input.requestId,
      kind,
      target: input.kind === 'invalid' ? input.targetLabel : input.targetLabel,
      hop: input.hop,
      reason: input.reason,
      detail: input.detail,
      ...(input.target.path ? { path: input.target.path } : {}),
      ...(input.target.symbol ? { symbol: input.target.symbol } : {}),
      ...(input.target.lineStart !== undefined ? { line: input.target.lineStart } : {}),
    });
    if (input.kind !== 'invalid' && input.key && !this.resultByKey.has(input.key)) {
      this.resultByKey.set(input.key, { result, index });
    }
    return { result, record };
  }

  private validatePath(
    rawPath: string,
    side: 'old' | 'new',
  ): { path: string } | { reason: ContextBrokerReason; detail: string } {
    const safe = isSafeRelativePath(rawPath);
    if (!safe) {
      return {
        reason: 'path_invalid',
        detail: `Path "${rawPath}" is not a safe repository-relative snapshot path.`,
      };
    }
    if (this.includeFile && !this.includeFile(safe)) {
      return {
        reason: 'path_out_of_scope',
        detail: `Path "${safe}" is excluded by the review source filter and cannot be retrieved.`,
      };
    }
    if (!this.snapshot.hasFile(safe, side)) {
      return {
        reason: 'path_not_in_manifest',
        detail: `Path "${safe}" does not exist on the captured ${side} snapshot manifest.`,
      };
    }
    return { path: safe };
  }

  private readText(
    relPath: string,
    side: 'old' | 'new',
  ): { text: string; digest: string } | { reason: ContextBrokerReason; detail: string } {
    const bytes = this.snapshot.readBytes(relPath, side);
    const text = this.snapshot.readFile(relPath, side);
    if (bytes === null || text === null) {
      return {
        reason: 'unreadable',
        detail: `Captured ${side} snapshot of "${relPath}" is missing, binary or not readable text.`,
      };
    }
    return { text, digest: sha256(bytes) };
  }

  private executeRequest(request: ContextBrokerRequest): ExecutionDraft {
    switch (request.kind) {
      case 'range':
        return this.executeRange(request);
      case 'symbol':
        return this.executeSymbol(request);
      case 'references':
        return this.executeReferences(request);
      case 'counterpart':
        return this.executeCounterpart(request);
      case 'related_tests':
        return this.executeRelatedTests(request);
    }
  }

  private executeRange(request: Extract<ContextBrokerRequest, { kind: 'range' }>): ExecutionDraft {
    const side = request.side ?? 'new';
    const validation = this.validatePath(request.path, side);
    if ('reason' in validation) return { status: 'unresolved', ...validation };
    const content = this.readText(validation.path, side);
    if ('reason' in content) return { status: 'unresolved', ...content };
    if (request.lineEnd < request.lineStart) {
      return {
        status: 'unresolved',
        reason: 'line_range_invalid',
        detail: `Line range ${request.lineStart}-${request.lineEnd} is inverted.`,
      };
    }
    const lines = linesOf(content.text);
    if (request.lineStart < 1 || request.lineEnd > lines.length) {
      return {
        status: 'unresolved',
        reason: 'line_range_invalid',
        detail: `Line range ${request.lineStart}-${request.lineEnd} is outside captured ${validation.path} ` +
          `(${side} side has ${lines.length} line(s)).`,
      };
    }
    const excerpt = excerptOf(lines, request.lineStart, request.lineEnd);
    const span: ContextBrokerSpan = {
      path: validation.path,
      side,
      digest: content.digest,
      lineStart: request.lineStart,
      lineEnd: request.lineEnd,
      excerpt,
    };
    return { status: 'resolved', bytes: byteLength(excerpt), span };
  }

  private executeSymbol(request: Extract<ContextBrokerRequest, { kind: 'symbol' }>): ExecutionDraft {
    const side = request.side ?? 'new';
    const validation = this.validatePath(request.path, side);
    if ('reason' in validation) return { status: 'unresolved', ...validation };
    const result = resolveSymbolReferences(
      this.snapshot,
      [{ file: validation.path, symbol: request.symbol, side }],
      {
        side,
        priorityFiles: [validation.path],
        ...(this.includeFile ? { includeFile: (rel: string) => this.includeFile!(rel) } : {}),
        maxFiles: this.maxIndexFiles,
        maxBytes: this.maxIndexBytes,
        maxReferences: 1,
      },
    );
    const definitions: ContextBrokerDefinition[] = result.definitions.map((definition) => ({
      id: definition.id,
      file: definition.file,
      symbol: definition.symbol,
      qualifiedName: definition.qualifiedName,
      kind: definition.kind,
      side: definition.side,
      declarations: definition.declarations.map((decl) => ({
        path: decl.path,
        side: decl.side,
        digest: decl.digest,
        lineStart: decl.lineStart,
        lineEnd: decl.lineEnd,
        excerpt: decl.excerpt,
        symbol: definition.symbol,
      })),
    }));
    if (definitions.length === 0) {
      const unresolved = result.unresolved.find((item) => item.reason !== 'budget');
      return {
        status: 'unresolved',
        reason: 'symbol_not_found',
        detail: unresolved?.detail
          ?? `No snapshot definition resolved for ${validation.path}::${request.symbol} on the ${side} side.`,
      };
    }
    const bytes = definitions.reduce(
      (sum, def) => sum + def.declarations.reduce((inner, decl) => inner + byteLength(decl.excerpt), 0),
      0,
    );
    return { status: 'resolved', bytes, definitions };
  }

  private executeReferences(request: Extract<ContextBrokerRequest, { kind: 'references' }>): ExecutionDraft {
    const side = request.side ?? 'new';
    const validation = this.validatePath(request.path, side);
    if ('reason' in validation) return { status: 'unresolved', ...validation };
    const result = resolveSymbolReferences(
      this.snapshot,
      [{ file: validation.path, symbol: request.symbol, side }],
      {
        side,
        priorityFiles: [validation.path],
        ...(this.includeFile ? { includeFile: (rel: string) => this.includeFile!(rel) } : {}),
        maxFiles: this.maxIndexFiles,
        maxBytes: this.maxIndexBytes,
        maxReferences: this.maxReferences,
      },
    );
    const resolution = result.targetResolutions.find((item) => (
      normalizeRel(item.file) === validation.path && item.symbol === request.symbol
    ));
    const references: ContextBrokerReferenceSpan[] = result.references.map((ref) => ({
      path: ref.snapshot.path,
      side: ref.snapshot.side,
      digest: ref.snapshot.digest,
      lineStart: ref.snapshot.lineStart,
      lineEnd: ref.snapshot.lineEnd,
      excerpt: ref.snapshot.excerpt,
      symbol: ref.target.symbol,
      kind: ref.kind,
      provenance: ref.provenance,
      targetId: ref.targetId,
      ...(ref.callerSymbol ? { callerSymbol: ref.callerSymbol } : {}),
    }));
    if ((!resolution || !resolution.resolved) && references.length === 0) {
      const unresolved = result.unresolved.find((item) => item.reason !== 'budget');
      return {
        status: 'unresolved',
        reason: 'references_unresolved',
        detail: unresolved?.detail
          ?? `Reference target ${validation.path}::${request.symbol} did not resolve in the captured snapshot.`,
      };
    }
    if (references.length === 0) {
      return {
        status: 'unresolved',
        reason: 'references_unresolved',
        detail: `No snapshot references were found for ${validation.path}::${request.symbol} on the ${side} side.`,
      };
    }
    const bytes = references.reduce((sum, ref) => sum + byteLength(ref.excerpt), 0);
    return { status: 'resolved', bytes, references };
  }

  private executeCounterpart(
    request: Extract<ContextBrokerRequest, { kind: 'counterpart' }>,
  ): ExecutionDraft {
    const fromSide = request.side ?? 'new';
    if (
      (request.lineStart !== undefined && request.lineEnd === undefined)
      || (request.lineStart === undefined && request.lineEnd !== undefined)
    ) {
      return {
        status: 'unresolved',
        reason: 'invalid_request',
        detail: 'Counterpart request must provide both lineStart and lineEnd, or neither.',
      };
    }
    const safe = isSafeRelativePath(request.path);
    if (!safe) {
      return {
        status: 'unresolved',
        reason: 'path_invalid',
        detail: `Path "${request.path}" is not a safe repository-relative snapshot path.`,
      };
    }
    if (this.includeFile && !this.includeFile(safe)) {
      return {
        status: 'unresolved',
        reason: 'path_out_of_scope',
        detail: `Path "${safe}" is excluded by the review source filter and cannot be retrieved.`,
      };
    }
    if (!this.snapshot.hasFile(safe, fromSide)) {
      return {
        status: 'unresolved',
        reason: 'path_not_in_manifest',
        detail: `Path "${safe}" does not exist on the captured ${fromSide} snapshot manifest.`,
      };
    }
    const entry = this.snapshot.entryForPath(safe);
    const targetSide: 'old' | 'new' = fromSide === 'old' ? 'new' : 'old';
    const targetPath = entry
      ? (fromSide === 'new' ? (entry.oldPath ?? entry.path) : entry.path)
      : safe;
    if (!this.snapshot.hasFile(targetPath, targetSide)) {
      return {
        status: 'unresolved',
        reason: 'counterpart_unavailable',
        detail: `No captured ${targetSide} counterpart exists for "${safe}" (${fromSide} side).`,
      };
    }
    const content = this.readText(targetPath, targetSide);
    if ('reason' in content) return { status: 'unresolved', ...content };
    const lines = linesOf(content.text);
    const lineStart = request.lineStart ?? 1;
    const lineEnd = request.lineEnd ?? lines.length;
    if (lineEnd < lineStart || lineStart < 1 || lineEnd > lines.length) {
      return {
        status: 'unresolved',
        reason: 'line_range_invalid',
        detail: `Line range ${lineStart}-${lineEnd} is outside captured counterpart ${targetPath} ` +
          `(${targetSide} side has ${lines.length} line(s)).`,
      };
    }
    const excerpt = excerptOf(lines, lineStart, lineEnd);
    const counterpart: ContextBrokerCounterpart = {
      fromSide,
      side: targetSide,
      path: targetPath,
      exists: true,
      digest: content.digest,
      lineStart,
      lineEnd,
      lineCount: lines.length,
      excerpt,
    };
    return { status: 'resolved', bytes: byteLength(excerpt), counterpart };
  }

  private executeRelatedTests(
    request: Extract<ContextBrokerRequest, { kind: 'related_tests' }>,
  ): ExecutionDraft {
    const side = request.side ?? 'new';
    const validation = this.validatePath(request.path, side);
    if ('reason' in validation) return { status: 'unresolved', ...validation };
    const sourcePath = validation.path;
    const baseName = path.posix.basename(sourcePath).replace(/\.[^.]+$/, '');
    const testsByKey = new Map<string, ContextBrokerTestMatch>();

    if (request.symbol) {
      try {
        const result = resolveSymbolReferences(
          this.snapshot,
          [{ file: sourcePath, symbol: request.symbol, side }],
          {
            side,
            priorityFiles: [sourcePath],
            ...(this.includeFile ? { includeFile: (rel: string) => this.includeFile!(rel) } : {}),
            maxFiles: this.maxIndexFiles,
            maxBytes: this.maxIndexBytes,
            maxReferences: this.maxReferences,
          },
        );
        for (const ref of result.references) {
          const refPath = normalizeRel(ref.snapshot.path);
          if (!isTestPath(refPath)) continue;
          if (this.includeFile && !this.includeFile(refPath)) continue;
          const key = `${ref.side}:${refPath}:${ref.snapshot.lineStart}:${ref.snapshot.lineEnd}`;
          if (testsByKey.has(key)) continue;
          testsByKey.set(key, {
            path: refPath,
            side: ref.side,
            digest: ref.snapshot.digest,
            lineStart: ref.snapshot.lineStart,
            lineEnd: ref.snapshot.lineEnd,
            excerpt: ref.snapshot.excerpt,
            symbol: request.symbol,
            provenance: 'resolved',
            reason: `resolved ${ref.kind} reference to ${sourcePath}::${request.symbol} in related test`,
          });
        }
      } catch {
        // Heuristic snapshot scanning below still runs and is explicitly labeled.
      }
    }

    if (testsByKey.size === 0) {
      const manifestFiles = this.snapshot.listFiles(side)
        .filter((relPath) => isTestPath(relPath))
        .filter((relPath) => !this.includeFile || this.includeFile(relPath))
        .slice(0, this.maxTestFiles);
      const needles = [request.symbol, baseName].filter(
        (value): value is string => typeof value === 'string' && value.length >= 2,
      );
      for (const testPath of manifestFiles) {
        const content = this.readText(testPath, side);
        if ('reason' in content) continue;
        const lines = linesOf(content.text);
        let matchesInFile = 0;
        for (let i = 0; i < lines.length && matchesInFile < MAX_TEST_MATCHES_PER_FILE; i++) {
          const line = lines[i];
          const mentioned = needles.some((needle) => (
            containsWord(line, needle)
            || line.includes(`/${needle}`)
            || line.includes(`./${needle}`)
          ));
          if (!mentioned) continue;
          if (/^\s*(?:import|export)\s/.test(line) && request.symbol && containsWord(line, request.symbol)) {
            // Import lines are kept only when they carry a test usage context;
            // avoid returning every import as a test witness.
            const rest = lines.slice(i + 1, i + 6).join('\n');
            if (!containsWord(rest, request.symbol) && !rest.includes(baseName)) continue;
          }
          const key = `${side}:${testPath}:${i + 1}:${i + 1}`;
          if (testsByKey.has(key)) continue;
          testsByKey.set(key, {
            path: testPath,
            side,
            digest: content.digest,
            lineStart: i + 1,
            lineEnd: i + 1,
            excerpt: line,
            ...(request.symbol ? { symbol: request.symbol } : {}),
            provenance: 'heuristic',
            reason: `heuristic snapshot test scan matched ${needles.join(' / ')}`,
          });
          matchesInFile += 1;
        }
      }
    }

    const tests = Array.from(testsByKey.values()).sort((a, b) => (
      a.path.localeCompare(b.path)
      || a.side.localeCompare(b.side)
      || a.lineStart - b.lineStart
      || a.lineEnd - b.lineEnd
    ));
    if (tests.length === 0) {
      return {
        status: 'unresolved',
        reason: 'no_related_tests',
        detail: `No related test references were found for ${sourcePath}` +
          `${request.symbol ? `::${request.symbol}` : ''} on the ${side} side.`,
      };
    }
    const bytes = tests.reduce((sum, test) => sum + byteLength(test.excerpt), 0);
    return { status: 'resolved', bytes, tests };
  }
}

function cloneResult(result: ContextBrokerResult): ContextBrokerResult {
  return {
    ...result,
    request: { ...result.request },
    ...(result.span ? { span: { ...result.span } } : {}),
    ...(result.definitions
      ? {
          definitions: result.definitions.map((def) => ({
            ...def,
            declarations: def.declarations.map((decl) => ({ ...decl })),
          })),
        }
      : {}),
    ...(result.references ? { references: result.references.map((ref) => ({ ...ref })) } : {}),
    ...(result.counterpart ? { counterpart: { ...result.counterpart } } : {}),
    ...(result.tests ? { tests: result.tests.map((test) => ({ ...test })) } : {}),
  };
}

// Zod schemas for report embedding and consumer validation.
export const ContextBrokerSpanSchema = z.object({
  path: z.string().min(1),
  side: z.enum(SIDE_VALUES),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  excerpt: z.string(),
  symbol: z.string().min(1).optional(),
}).strict();

export const ContextBrokerRequestSchemaForReport = ContextBrokerRequestSchema;

const ContextBrokerReferenceSchema = ContextBrokerSpanSchema.extend({
  kind: z.string().min(1),
  provenance: z.enum(['resolved', 'heuristic']),
  targetId: z.string().min(1),
  callerSymbol: z.string().min(1).optional(),
}).strict();

const ContextBrokerDefinitionSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  symbol: z.string().min(1),
  qualifiedName: z.string().min(1),
  kind: z.string().min(1),
  side: z.enum(SIDE_VALUES),
  declarations: z.array(ContextBrokerSpanSchema),
}).strict();

const ContextBrokerCounterpartSchema = z.object({
  fromSide: z.enum(SIDE_VALUES),
  side: z.enum(SIDE_VALUES),
  path: z.string().min(1),
  exists: z.boolean(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  excerpt: z.string(),
}).strict();

const ContextBrokerTestMatchSchema = ContextBrokerSpanSchema.extend({
  provenance: z.enum(['resolved', 'heuristic']),
  reason: z.string().min(1),
}).strict();

const REASON_VALUES = [
  'invalid_request',
  'path_invalid',
  'path_out_of_scope',
  'path_not_in_manifest',
  'line_range_invalid',
  'unreadable',
  'symbol_not_found',
  'references_unresolved',
  'counterpart_unavailable',
  'no_related_tests',
  'request_budget',
  'byte_budget',
  'hop_budget',
  'time_budget',
  'aborted',
] as const;

const ContextBrokerReasonSchema = z.enum(REASON_VALUES);

const ContextBrokerRequestRecordSchema = z.object({
  index: z.number().int().nonnegative(),
  requestId: z.string().min(1),
  kind: z.enum(['range', 'symbol', 'references', 'counterpart', 'related_tests', 'invalid']),
  target: z.object({
    path: z.string().optional(),
    symbol: z.string().optional(),
    side: z.enum(SIDE_VALUES).optional(),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
  }).strict(),
  hop: z.number().int(),
  status: z.enum(['resolved', 'unresolved']),
  repeated: z.boolean(),
  bytes: z.number().int().nonnegative(),
  resultId: z.string().min(1).optional(),
  reason: ContextBrokerReasonSchema.optional(),
  detail: z.string().optional(),
}).strict();

const ContextBrokerResultSchema = z.object({
  id: z.string().min(1),
  requestIndex: z.number().int().nonnegative(),
  request: z.union([
    ContextBrokerRequestSchema,
    z.object({ kind: z.enum(['range', 'symbol', 'references', 'counterpart', 'related_tests']) }).strict(),
  ]),
  hop: z.number().int(),
  status: z.enum(['resolved', 'unresolved']),
  repeated: z.boolean(),
  bytes: z.number().int().nonnegative(),
  reason: ContextBrokerReasonSchema.optional(),
  detail: z.string().optional(),
  span: ContextBrokerSpanSchema.optional(),
  definitions: z.array(ContextBrokerDefinitionSchema).optional(),
  references: z.array(ContextBrokerReferenceSchema).optional(),
  counterpart: ContextBrokerCounterpartSchema.optional(),
  tests: z.array(ContextBrokerTestMatchSchema).optional(),
}).strict();

const ContextBrokerUnresolvedSchema = z.object({
  index: z.number().int().nonnegative(),
  requestId: z.string().min(1),
  kind: z.enum(['range', 'symbol', 'references', 'counterpart', 'related_tests', 'invalid']),
  target: z.string(),
  hop: z.number().int(),
  reason: ContextBrokerReasonSchema,
  detail: z.string().min(1),
  path: z.string().optional(),
  symbol: z.string().optional(),
  line: z.number().int().positive().optional(),
}).strict();

export const ContextBrokerInventorySchema = z.object({
  version: z.literal(CONTEXT_BROKER_VERSION),
  snapshot: z.object({
    manifestDigest: z.string().min(1),
    mode: z.enum(['staged', 'range']),
  }).strict(),
  limits: z.object({
    maxRequests: z.number().int().positive(),
    maxHops: z.number().int().nonnegative(),
    maxBytes: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
  }).strict(),
  usage: z.object({
    requests: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    elapsedMs: z.number().nonnegative(),
    maxHopObserved: z.number().int().nonnegative(),
  }).strict(),
  requests: z.array(ContextBrokerRequestRecordSchema),
  results: z.array(ContextBrokerResultSchema),
  unresolved: z.array(ContextBrokerUnresolvedSchema),
  repeatedRequests: z.array(z.object({
    index: z.number().int().nonnegative(),
    firstIndex: z.number().int().nonnegative(),
    requestId: z.string().min(1),
    kind: z.enum(['range', 'symbol', 'references', 'counterpart', 'related_tests']),
    target: z.string(),
  }).strict()),
  termination: z.object({
    reason: z.enum(['complete', 'request_budget', 'byte_budget', 'hop_budget', 'time_budget', 'aborted']),
    detail: z.string().min(1),
  }).strict(),
}).strict();

/** Deterministic context-token estimate for broker results (used by deep review). */
export function estimateBrokerResultTokens(result: ContextBrokerResult): number {
  const parts: string[] = [];
  if (result.span) parts.push(result.span.excerpt);
  for (const def of result.definitions ?? []) {
    for (const decl of def.declarations) parts.push(decl.excerpt);
  }
  for (const ref of result.references ?? []) parts.push(ref.excerpt);
  if (result.counterpart) parts.push(result.counterpart.excerpt);
  for (const test of result.tests ?? []) parts.push(test.excerpt);
  return estimateTokens(parts.join('\n'));
}
