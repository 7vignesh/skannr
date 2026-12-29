/**
 * Corpus loading, integrity validation and leak checks for R0.
 *
 * The reviewer-visible input for a case is exactly its fixture `base/` tree
 * plus `candidate.patch`. Oracle ground truth and future fix patches live in a
 * separate `oracle/` tree and are never returned by `buildReviewerInput`.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  BaselineSchema,
  CaseManifestSchema,
  OracleSchema,
  type Baseline,
  type CaseManifest,
  type Oracle,
} from './schema';

/** Repository root, whether running from src/ under ts-jest or dist/ after build. */
export const DEFAULT_REVIEW_ROOT = path.resolve(__dirname, '..', '..', 'benchmarks', 'review');

export interface LoadedCase {
  manifest: CaseManifest;
  oracle: Oracle;
}

export interface ReviewerInput {
  /** Opaque id shown to reviewers; the internal case id is never included. */
  reviewerId: string;
  requirements: string[];
  /** Paths relative to the fixture base, with exact file bytes. */
  baseFiles: Array<{ path: string; content: Buffer }>;
  candidatePatch: Buffer;
}

function readJsonFile(file: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseSchema<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } } },
  raw: unknown,
  source: string,
): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`${source} is invalid:\n${details}`);
}

export function loadBaseline(root: string = DEFAULT_REVIEW_ROOT): Baseline {
  return parseSchema(BaselineSchema, readJsonFile(path.join(root, 'baseline.json')), 'baseline.json');
}

export function listCaseIds(root: string = DEFAULT_REVIEW_ROOT): string[] {
  const dir = path.join(root, 'cases');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();
}

export function loadCaseManifest(caseId: string, root: string = DEFAULT_REVIEW_ROOT): CaseManifest {
  const file = path.join(root, 'cases', `${caseId}.json`);
  return parseSchema(CaseManifestSchema, readJsonFile(file), `cases/${caseId}.json`);
}

export function loadOracle(caseId: string, root: string = DEFAULT_REVIEW_ROOT): Oracle {
  const file = path.join(root, 'oracle', `${caseId}.json`);
  return parseSchema(OracleSchema, readJsonFile(file), `oracle/${caseId}.json`);
}

export function loadAllCases(root: string = DEFAULT_REVIEW_ROOT): LoadedCase[] {
  return listCaseIds(root).map((caseId) => ({
    manifest: loadCaseManifest(caseId, root),
    oracle: loadOracle(caseId, root),
  }));
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveWithin(root: string, rel: string, label: string): string {
  const abs = path.resolve(root, rel);
  if (!isInside(path.resolve(root), abs)) {
    throw new Error(`${label} escapes ${root}: ${rel}`);
  }
  return abs;
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        out.push(`${toPosix(path.relative(dir, abs))} (symlink)`);
      } else if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        out.push(toPosix(path.relative(dir, abs)));
      }
    }
  };
  walk(dir);
  return out;
}

/** Deterministic digest of a fixture tree: sorted relative path + bytes for every file. */
export function fixtureDigest(fixtureDir: string): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files.push(toPosix(path.relative(fixtureDir, abs)));
    }
  };
  walk(fixtureDir);
  const h = crypto.createHash('sha256');
  for (const rel of files.sort()) {
    h.update(rel);
    h.update('\0');
    h.update(fs.readFileSync(path.join(fixtureDir, ...rel.split('/'))));
    h.update('\0');
  }
  return h.digest('hex');
}

/** Reviewer-visible input only: requirements, base snapshot files and the candidate patch. */
export function buildReviewerInput(loaded: LoadedCase, root: string = DEFAULT_REVIEW_ROOT): ReviewerInput {
  const { manifest } = loaded;
  const baseDir = resolveWithin(root, manifest.fixture.baseDir, 'fixture.baseDir');
  const patchPath = resolveWithin(root, manifest.fixture.candidatePatch, 'fixture.candidatePatch');
  const baseFiles = walkFiles(baseDir).map((rel) => ({
    path: rel,
    content: fs.readFileSync(path.join(baseDir, rel)),
  }));
  return {
    reviewerId: manifest.reviewerId,
    requirements: [...manifest.requirements],
    baseFiles,
    candidatePatch: fs.readFileSync(patchPath),
  };
}

function fileLines(file: string): string[] {
  const text = fs.readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
  return text.split('\n');
}

function addedLines(patch: string): string[] {
  return patch
    .split(/\r?\n/)
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1));
}

function isPatchHeaderForPath(line: string, prefix: string, repoPath: string): boolean {
  const expected = `${prefix}${repoPath}`;
  return line === expected || line.startsWith(`${expected}\t`);
}

function patchHasPath(patch: string, repoPath: string): boolean {
  const expectedDiff = `diff --git a/${repoPath} b/${repoPath}`;
  return patch.split(/\r?\n/).some((line) =>
    line === expectedDiff ||
    isPatchHeaderForPath(line, '--- a/', repoPath) ||
    isPatchHeaderForPath(line, '+++ b/', repoPath),
  );
}

function patchHasOldPath(patch: string, repoPath: string): boolean {
  return patch.split(/\r?\n/).some((line) => isPatchHeaderForPath(line, '--- a/', repoPath));
}

function sameTree(expectedDir: string, actualDir: string): string[] {
  const expected = walkFiles(expectedDir);
  const actual = walkFiles(actualDir).filter((p) => !p.startsWith('.git/') && p !== '.git');
  const problems: string[] = [];
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  for (const p of expected) {
    if (!actualSet.has(p)) problems.push(`patch result is missing ${p}`);
  }
  for (const p of actual) {
    if (!expectedSet.has(p)) problems.push(`patch result has unexpected file ${p}`);
  }
  for (const p of expected) {
    if (actualSet.has(p)) {
      const a = fs.readFileSync(path.join(expectedDir, p));
      const b = fs.readFileSync(path.join(actualDir, p));
      if (!a.equals(b)) problems.push(`patch result differs from candidate snapshot at ${p}`);
    }
  }
  return problems;
}

/**
 * Apply `candidate.patch` to a temporary copy of the fixture base and verify
 * that the resulting tree is byte-identical to the fixture candidate snapshot.
 */
export function verifyPatchApplication(loaded: LoadedCase, root: string = DEFAULT_REVIEW_ROOT): string[] {
  const { manifest } = loaded;
  const baseDir = resolveWithin(root, manifest.fixture.baseDir, 'fixture.baseDir');
  const candidateDir = resolveWithin(root, manifest.fixture.candidateDir, 'fixture.candidateDir');
  const patchPath = resolveWithin(root, manifest.fixture.candidatePatch, 'fixture.candidatePatch');
  const problems: string[] = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-patch-'));
  try {
    for (const rel of walkFiles(baseDir)) {
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(baseDir, rel), dest);
    }
    execFileSync('git', ['init', '-q'], { cwd: tmp, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', patchPath],
      { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    problems.push(...sameTree(candidateDir, tmp));
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    problems.push(`candidate.patch does not apply cleanly to base: ${stderr.trim() || String(err)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return problems;
}

/**
 * Validate one case manifest + oracle against its fixture and oracle files.
 * Returns a list of problems (empty when the case is sound).
 */
export function validateCase(
  loaded: LoadedCase,
  root: string = DEFAULT_REVIEW_ROOT,
  options: { verifyPatches?: boolean } = {},
): string[] {
  const problems: string[] = [];
  const { manifest, oracle } = loaded;
  const problem = (message: string): void => {
    problems.push(`${manifest.id}: ${message}`);
  };

  if (manifest.reviewerId.includes(manifest.id) || manifest.reviewerId === manifest.id) {
    problem('reviewerId must be opaque and must not embed the internal case id');
  }
  if (manifest.id !== oracle.caseId) {
    problem(`oracle caseId ${oracle.caseId} does not match manifest id`);
  }

  // Fixture paths must live under fixtures/<id>/ and stay inside review root.
  const expectedBase = `fixtures/${manifest.fixture.id}/base`;
  const expectedCandidate = `fixtures/${manifest.fixture.id}/candidate`;
  const expectedPatch = `fixtures/${manifest.fixture.id}/candidate.patch`;
  if (manifest.fixture.baseDir !== expectedBase) problem(`fixture.baseDir must be ${expectedBase}`);
  if (manifest.fixture.candidateDir !== expectedCandidate) problem(`fixture.candidateDir must be ${expectedCandidate}`);
  if (manifest.fixture.candidatePatch !== expectedPatch) problem(`fixture.candidatePatch must be ${expectedPatch}`);

  const fixtureDir = resolveWithin(root, `fixtures/${manifest.fixture.id}`, 'fixture directory');
  const baseDir = resolveWithin(root, manifest.fixture.baseDir, 'fixture.baseDir');
  const candidateDir = resolveWithin(root, manifest.fixture.candidateDir, 'fixture.candidateDir');
  const patchPath = resolveWithin(root, manifest.fixture.candidatePatch, 'fixture.candidatePatch');
  const hasBaseDir = fs.existsSync(baseDir) && fs.statSync(baseDir).isDirectory();
  const topEntries = fs.existsSync(fixtureDir)
    ? fs.readdirSync(fixtureDir).sort()
    : [];
  // Git does not track empty directories, so an additions-only fixture has no
  // base/ directory after checkout. That is valid when every changed path
  // exists in the candidate snapshot.
  const expectedEntries = hasBaseDir
    ? ['base', 'candidate', 'candidate.patch']
    : ['candidate', 'candidate.patch'];
  if (JSON.stringify(topEntries) !== JSON.stringify(expectedEntries)) {
    problem(
      `fixture directory must contain only ${expectedEntries.join(', ')}; found ${topEntries.join(', ') || '(missing)'}`,
    );
  }

  if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) problem('fixture candidate directory is missing');
  if (!fs.existsSync(patchPath)) problem('fixture candidate.patch is missing');

  if (fs.existsSync(fixtureDir)) {
    const actualDigest = fixtureDigest(fixtureDir);
    if (actualDigest !== manifest.fixture.sha256) {
      problem(`fixture digest mismatch: expected ${manifest.fixture.sha256}, got ${actualDigest}`);
    }
  }

  const changed = new Set(manifest.changedPaths);
  const baseFiles = hasBaseDir ? walkFiles(baseDir) : [];
  const candidateFiles = walkFiles(candidateDir);
  const candidatePatch = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf-8') : '';
  if (!hasBaseDir) {
    for (const rel of manifest.changedPaths) {
      if (!candidateFiles.includes(rel) || patchHasOldPath(candidatePatch, rel)) {
        problem(`fixture base directory is missing for changed path ${rel}`);
      }
    }
  }
  for (const rel of baseFiles) {
    if (!changed.has(rel)) problem(`fixture base contains undeclared path ${rel}`);
  }
  for (const rel of candidateFiles) {
    if (!changed.has(rel)) problem(`fixture candidate contains undeclared path ${rel}`);
  }
  for (const rel of manifest.changedPaths) {
    if (!baseFiles.includes(rel) && !candidateFiles.includes(rel)) {
      problem(`changed path ${rel} appears in neither base nor candidate snapshot`);
    }
  }

  if (candidatePatch.length === 0) problem('candidate.patch is empty');
  for (const rel of manifest.changedPaths) {
    if (!patchHasPath(candidatePatch, rel)) problem(`candidate.patch does not mention changed path ${rel}`);
  }

  if (options.verifyPatches !== false) {
    problems.push(...verifyPatchApplication(loaded, root));
  }

  const expectedFixCommits = new Set(oracle.defects.map((d) => d.fixCommit));
  const manifestFixCommits = new Set(manifest.source.fixCommits);
  if (expectedFixCommits.size !== manifestFixCommits.size ||
      [...expectedFixCommits].some((c) => !manifestFixCommits.has(c))) {
    problem('manifest source.fixCommits must equal the oracle defect fix commits');
  }
  if (oracle.verdict === 'clean' && manifest.source.fixCommits.length > 0) {
    problem('clean cases must not list fix commits');
  }

  const candidateTextCache = new Map<string, string[]>();
  const candidateLines = (rel: string): string[] => {
    if (!candidateTextCache.has(rel)) {
      const abs = path.join(candidateDir, rel);
      candidateTextCache.set(rel, fs.existsSync(abs) ? fileLines(abs) : []);
    }
    return candidateTextCache.get(rel)!;
  };
  const candidateContent = candidateFiles
    .map((rel) => fs.readFileSync(path.join(candidateDir, rel), 'utf-8'))
    .join('\n');
  const requirementsText = manifest.requirements.join('\n');

  for (const ref of manifest.source.issueRefs) {
    if (requirementsText.includes(ref)) {
      problem(`leak: requirements contain curator issue reference ${ref}`);
    }
  }

  for (const defect of oracle.defects) {
    const label = `${defect.id}`;
    for (const [kind, value] of [
      ['defect id', defect.id],
      ['defect title', defect.title],
      ['fix commit', defect.fixCommit],
    ] as const) {
      if (requirementsText.includes(value)) {
        problem(`${label}: leak: requirements contain ${kind}`);
      }
    }
    for (const rel of defect.changedPaths) {
      if (!changed.has(rel)) problem(`${label}: defect changedPath ${rel} is not in manifest changedPaths`);
    }
    for (const rel of defect.match.files) {
      if (!changed.has(rel)) problem(`${label}: match file ${rel} is not a candidate changed path`);
    }
    for (const loc of defect.locations) {
      if (!changed.has(loc.file)) problem(`${label}: location file ${loc.file} is not a changed path`);
      const lines = candidateLines(loc.file);
      if (lines.length === 0) problem(`${label}: location file ${loc.file} missing from candidate snapshot`);
      else if (loc.lineEnd > lines.length) {
        problem(`${label}: location ${loc.file}:${loc.lineEnd} exceeds candidate file length ${lines.length}`);
      }
    }
    if (defect.evidence.length === 0) problem(`${label}: missing evidence`);
    for (const ev of defect.evidence) {
      if (!changed.has(ev.file)) problem(`${label}: evidence file ${ev.file} is not a changed path`);
      const lines = candidateLines(ev.file);
      if (lines.length === 0) {
        problem(`${label}: evidence file ${ev.file} missing from candidate snapshot`);
      } else if (ev.line > lines.length) {
        problem(`${label}: evidence line ${ev.line} exceeds ${ev.file} length ${lines.length}`);
      } else if (!lines[ev.line - 1].includes(ev.quote)) {
        problem(`${label}: evidence quote not found on ${ev.file}:${ev.line}`);
      }
    }

    // Leak checks: candidate input must not contain future regression test names.
    for (const ref of defect.regressionReferences) {
      if (ref.commit !== defect.fixCommit) {
        problem(`${label}: regression reference commit ${ref.commit} differs from fixCommit`);
      }
      if (requirementsText.includes(ref.testName)) {
        problem(`${label}: leak: requirements contain future test name "${ref.testName}"`);
      }
      if (candidateContent.includes(ref.testName)) {
        problem(`${label}: leak: candidate snapshot contains future test name "${ref.testName}"`);
      }
      if (candidatePatch.includes(ref.testName)) {
        problem(`${label}: leak: candidate.patch contains future test name "${ref.testName}"`);
      }
      if (candidatePatch.includes(defect.fixCommit)) {
        problem(`${label}: leak: candidate.patch contains fix commit id`);
      }
    }

    // Future fix patch is separate from fixture inputs and grounds regression references.
    const fixPatchPath = resolveWithin(root, defect.fixPatch, 'fixPatch');
    if (isInside(fixtureDir, fixPatchPath)) {
      problem(`${label}: fix patch must not live inside fixture input`);
    }
    if (!defect.fixPatch.startsWith('oracle/')) {
      problem(`${label}: fixPatch must live under oracle/`);
    }
    if (!fs.existsSync(fixPatchPath)) {
      problem(`${label}: fix patch ${defect.fixPatch} is missing`);
    } else {
      const fixPatch = fs.readFileSync(fixPatchPath, 'utf-8');
      const added = addedLines(fixPatch).join('\n');
      for (const ref of defect.regressionReferences) {
        if (!patchHasPath(fixPatch, ref.path)) {
          problem(`${label}: fix patch does not touch regression test path ${ref.path}`);
        }
        if (!added.includes(ref.testName)) {
          problem(`${label}: fix patch does not add regression test "${ref.testName}"`);
        }
      }
    }
  }

  // Clean cases need explicit adjudication evidence.
  if (oracle.verdict === 'clean' && oracle.clean) {
    if (!oracle.clean.rationale.trim()) problem('clean case rationale is empty');
    for (const rel of oracle.clean.filesReviewed) {
      if (!changed.has(rel)) problem(`clean case reviews ${rel}, which is not a changed path`);
    }
  }

  return problems;
}

export interface CorpusValidation {
  cases: LoadedCase[];
  problems: string[];
}

/**
 * Load and validate the entire corpus: schema, fixture digests, patch
 * application, evidence, regression references, leak checks, split/series
 * hygiene and baseline pinning.
 */
export function validateCorpus(
  root: string = DEFAULT_REVIEW_ROOT,
  options: { verifyPatches?: boolean } = {},
): CorpusValidation {
  const cases = loadAllCases(root);
  const problems: string[] = [];

  const baselineFile = path.join(root, 'baseline.json');
  try {
    const baseline = parseSchema(BaselineSchema, readJsonFile(baselineFile), 'baseline.json');
    if (!baseline.legacyGuard.fileSha256 || Object.keys(baseline.legacyGuard.fileSha256).length === 0) {
      problems.push('baseline.json: legacyGuard.fileSha256 must pin the Guard files');
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  const ids = new Set<string>();
  const reviewerIds = new Set<string>();
  for (const loaded of cases) {
    if (ids.has(loaded.manifest.id)) problems.push(`duplicate case id: ${loaded.manifest.id}`);
    ids.add(loaded.manifest.id);
    if (reviewerIds.has(loaded.manifest.reviewerId)) {
      problems.push(`duplicate opaque reviewerId: ${loaded.manifest.reviewerId}`);
    }
    reviewerIds.add(loaded.manifest.reviewerId);
    problems.push(...validateCase(loaded, root, options));
  }

  // Related changes stay in one split: every series appears in exactly one split.
  const seriesSplits = new Map<string, Set<string>>();
  for (const { manifest } of cases) {
    const set = seriesSplits.get(manifest.series) ?? new Set<string>();
    set.add(manifest.split);
    seriesSplits.set(manifest.series, set);
  }
  for (const [series, splits] of seriesSplits) {
    if (splits.size > 1) {
      problems.push(`series ${series} is split across ${[...splits].join(', ')}`);
    }
  }

  return { cases, problems };
}
