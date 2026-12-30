/**
 * R0.a corpus integrity, blinding and leak regression tests.
 *
 * These tests are deterministic and fully offline: they validate the pinned
 * baseline, fixture snapshots/patches, oracle evidence and regression
 * references, and verify that reviewer input contains no oracle or future-fix
 * information. No model is called.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  DEFAULT_REVIEW_ROOT,
  buildReviewerInput,
  fixtureDigest,
  listCaseIds,
  loadAllCases,
  loadBaseline,
  loadCaseManifest,
  loadOracle,
  validateCase,
  validateCorpus,
  verifyPatchApplication,
  type LoadedCase,
} from '../src/review-benchmark/corpus';
import {
  CaseManifestSchema,
  OracleSchema,
  type Oracle,
} from '../src/review-benchmark/schema';

function copyCorpus(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-corpus-'));
  fs.cpSync(DEFAULT_REVIEW_ROOT, tmp, { recursive: true });
  return tmp;
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

describe('pinned baseline', () => {
  it('pins the starting commit, package, license and authorization state', () => {
    const baseline = loadBaseline();
    expect(baseline.commit).toBe('92a1365188a49c8dc90773392f1f8ac1a6e88f90');
    expect(baseline.repository).toBe('https://github.com/7vignesh/skannr');
    expect(baseline.license).toBe('MIT');
    expect(baseline.package).toEqual({ name: 'skannr', version: '0.3.1', nodeEngine: '>=20' });
    expect(baseline.environment.liveModelRunsAuthorized).toBe(false);
    expect(baseline.legacyGuard.publicEntryPoints.join('\n')).toContain('runGuardReview');
    expect(Object.keys(baseline.legacyGuard.fileSha256)).toContain('src/guard/index.ts');
  });

  it('pins every legacy Guard source file byte-for-byte to the baseline commit', () => {
    const baseline = loadBaseline();
    const repoRoot = path.resolve(DEFAULT_REVIEW_ROOT, '..', '..');
    const pinned = Object.keys(baseline.legacyGuard.fileSha256).sort();
    expect(pinned.length).toBeGreaterThan(0);

    let hasBaselineObject = false;
    try {
      execFileSync('git', ['cat-file', '-e', `${baseline.commit}^{commit}`], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      hasBaselineObject = true;
    } catch {
      hasBaselineObject = false;
    }

    if (hasBaselineObject) {
      const commitFiles = execFileSync(
        'git',
        ['ls-tree', '-r', '--name-only', baseline.commit, '--', 'src/guard'],
        { cwd: repoRoot, encoding: 'utf-8' },
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .filter((f) => f.endsWith('.ts'))
        .sort();
      expect(commitFiles).toEqual(pinned);
      for (const rel of pinned) {
        const bytes = execFileSync('git', ['show', `${baseline.commit}:${rel}`], {
          cwd: repoRoot,
          maxBuffer: 16 * 1024 * 1024,
        });
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        expect(digest).toBe(baseline.legacyGuard.fileSha256[rel]);
      }
    } else {
      // Shallow CI checkouts do not contain historical commit objects. Still
      // verify pinned files exist and hashes are well-formed.
      for (const rel of pinned) {
        expect(fs.existsSync(path.join(repoRoot, rel))).toBe(true);
        expect(baseline.legacyGuard.fileSha256[rel]).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });
});

describe('curated corpus', () => {
  let loaded: LoadedCase[];

  beforeAll(() => {
    loaded = loadAllCases();
  });

  it('validates every case, fixture, patch, evidence quote and fix reference', () => {
    const result = validateCorpus(undefined, { verifyPatches: true });
    expect(result.problems).toEqual([]);
    expect(result.cases.length).toBe(11);
    expect(listCaseIds()).toEqual(loaded.map((c) => c.manifest.id));
  }, 30000);

  it('meets the pilot composition and keeps related series in one split', () => {
    const defectCases = loaded.filter((c) => c.oracle.verdict === 'defect');
    const cleanCases = loaded.filter((c) => c.oracle.verdict === 'clean');
    const defects = defectCases.flatMap((c) => c.oracle.defects);
    expect(loaded.length).toBe(11);
    expect(defectCases.length).toBe(7);
    expect(cleanCases.length).toBe(4);
    expect(defects.length).toBe(11);

    const bySplit = new Map<string, { cases: number; defects: number; clean: number }>();
    for (const c of loaded) {
      const entry = bySplit.get(c.manifest.split) ?? { cases: 0, defects: 0, clean: 0 };
      entry.cases += 1;
      entry.defects += c.oracle.defects.length;
      if (c.oracle.verdict === 'clean') entry.clean += 1;
      bySplit.set(c.manifest.split, entry);
    }
    expect(bySplit.get('development')).toEqual({ cases: 2, defects: 4, clean: 1 });
    expect(bySplit.get('calibration')).toEqual({ cases: 4, defects: 3, clean: 1 });
    expect(bySplit.get('holdout')).toEqual({ cases: 5, defects: 4, clean: 2 });

    const seriesSplits = new Map<string, Set<string>>();
    const fixtureSplits = new Map<string, Set<string>>();
    for (const c of loaded) {
      const splits = seriesSplits.get(c.manifest.series) ?? new Set<string>();
      splits.add(c.manifest.split);
      seriesSplits.set(c.manifest.series, splits);
      const fixtureSet = fixtureSplits.get(c.manifest.fixture.id) ?? new Set<string>();
      fixtureSet.add(c.manifest.split);
      fixtureSplits.set(c.manifest.fixture.id, fixtureSet);
    }
    for (const splits of seriesSplits.values()) expect(splits.size).toBe(1);
    for (const splits of fixtureSplits.values()) expect(splits.size).toBe(1);
  });

  it('consolidates shared candidate snapshots so real co-located defects are not noise', () => {
    const guardCore = loaded.find((c) => c.manifest.id === 'guard-core-symbol-review')!;
    const tsAdapter = loaded.find((c) => c.manifest.id === 'ts-skeleton-adapter-initial')!;
    expect(guardCore.oracle.defects).toHaveLength(4);
    expect(new Set(guardCore.oracle.defects.map((d) => d.fixCommit)).size).toBe(4);
    expect(tsAdapter.oracle.defects).toHaveLength(2);
    expect(new Set(tsAdapter.oracle.defects.map((d) => d.fixCommit)).size).toBe(2);
    expect(guardCore.manifest.source.fixCommits).toHaveLength(4);
    expect(tsAdapter.manifest.source.fixCommits).toHaveLength(2);
  });

  it('documents source and MIT license for every fixture', () => {
    for (const { manifest } of loaded) {
      expect(manifest.source.repository).toBe('https://github.com/7vignesh/skannr');
      expect(manifest.source.license).toBe('MIT');
      expect(manifest.source.issueRefs.length).toBeGreaterThan(0);
      expect(manifest.source.baseCommit).not.toBe(manifest.source.candidateCommit);
      expect(manifest.changedPaths.length).toBeGreaterThan(0);
    }
    const readme = fs.readFileSync(path.join(DEFAULT_REVIEW_ROOT, 'README.md'), 'utf-8');
    expect(readme).toContain('92a1365188a49c8dc90773392f1f8ac1a6e88f90');
    expect(readme).toContain('MIT');
    expect(readme).toContain('humanConfirmed');
    expect(readme).toContain('Limitations');
  });

  it('requires explicit agent-adjudicated evidence for clean cases', () => {
    for (const { manifest, oracle } of loaded.filter((c) => c.oracle.verdict === 'clean')) {
      expect(oracle.defects).toEqual([]);
      expect(oracle.clean).not.toBeNull();
      expect(oracle.clean!.rationale.trim().length).toBeGreaterThanOrEqual(20);
      expect(oracle.clean!.checks.length).toBeGreaterThan(0);
      for (const file of oracle.clean!.filesReviewed) {
        expect(manifest.changedPaths).toContain(file);
      }
      expect(manifest.source.fixCommits).toEqual([]);
      expect(oracle.curation.adjudicatedBy.length).toBeGreaterThan(0);
      expect(oracle.curation.method.length).toBeGreaterThan(0);
      expect(oracle.curation.humanConfirmed).toBe(false);
    }
  });

  it('gives every defect case evidence backed by the candidate snapshot and fix patch', () => {
    for (const { manifest, oracle } of loaded.filter((c) => c.oracle.verdict === 'defect')) {
      expect(oracle.defects.length).toBeGreaterThan(0);
      expect(oracle.clean).toBeNull();
      const fixCommits = new Set(oracle.defects.map((d) => d.fixCommit));
      expect(new Set(manifest.source.fixCommits)).toEqual(fixCommits);
      for (const defect of oracle.defects) {
        expect(defect.evidence.length).toBeGreaterThan(0);
        expect(defect.locations.length).toBeGreaterThan(0);
        expect(defect.regressionReferences.length).toBeGreaterThan(0);
        expect(defect.match.files.every((f) => manifest.changedPaths.includes(f))).toBe(true);
      }
    }
  });
});

describe('reviewer input blinding', () => {
  it('returns only requirements, base files and candidate patch', () => {
    for (const loaded of loadAllCases()) {
      const { manifest, oracle } = loaded;
      const input = buildReviewerInput(loaded);
      expect(input.reviewerId).toBe(manifest.reviewerId);
      expect('caseId' in (input as unknown as Record<string, unknown>)).toBe(false);
      expect(input.requirements).toEqual(manifest.requirements);
      expect(input.candidatePatch.equals(fs.readFileSync(path.join(DEFAULT_REVIEW_ROOT, manifest.fixture.candidatePatch)))).toBe(true);

      const baseDir = path.join(DEFAULT_REVIEW_ROOT, manifest.fixture.baseDir);
      const baseRel = input.baseFiles.map((f) => f.path).sort();
      const expectedBaseRel: string[] = [];
      if (fs.existsSync(baseDir)) {
        const walk = (dir: string): void => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(abs);
            else expectedBaseRel.push(path.relative(baseDir, abs).split(path.sep).join('/'));
          }
        };
        walk(baseDir);
      }
      expect(baseRel).toEqual(expectedBaseRel.sort());
      for (const file of input.baseFiles) {
        expect(file.content.equals(fs.readFileSync(path.join(baseDir, file.path)))).toBe(true);
        expect(manifest.changedPaths).toContain(file.path);
        expect(file.path.startsWith('oracle/')).toBe(false);
      }

      const visibleText = [
        ...input.requirements,
        ...input.baseFiles.map((f) => f.content.toString('utf-8')),
        input.candidatePatch.toString('utf-8'),
      ].join('\n');
      for (const issueRef of manifest.source.issueRefs) {
        expect(input.requirements.join('\n')).not.toContain(issueRef);
      }
      for (const commit of manifest.source.fixCommits) {
        expect(visibleText).not.toContain(commit);
      }
      for (const defect of oracle.defects) {
        expect(visibleText).not.toContain(defect.id);
        expect(visibleText).not.toContain(defect.title);
        expect(visibleText).not.toContain(defect.fixCommit);
        expect(visibleText).not.toContain(defect.fixPatch);
        for (const ref of defect.regressionReferences) {
          expect(visibleText).not.toContain(ref.testName);
        }
      }
      if (oracle.clean) {
        expect(visibleText).not.toContain(oracle.clean.rationale);
      }
      expect(visibleText).not.toContain('"verdict"');
    }
  });
});

describe('validation catches tampering and malformed corpus data', () => {
  let tmp: string;
  let loaded: LoadedCase;

  beforeEach(() => {
    tmp = copyCorpus();
    loaded = loadAllCases(tmp).find((c) => c.manifest.id === 'agent-cli-forwarding')!;
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects unknown fields and invalid combinations with strict schemas', () => {
    const manifest = loaded.manifest;
    expect(CaseManifestSchema.safeParse({ ...manifest, defects: [] }).success).toBe(false);
    expect(CaseManifestSchema.safeParse({
      ...manifest,
      source: { ...manifest.source, baseCommit: 'abc' },
    }).success).toBe(false);
    expect(CaseManifestSchema.safeParse({
      ...manifest,
      source: { ...manifest.source, candidateCommit: manifest.source.baseCommit },
    }).success).toBe(false);
    expect(CaseManifestSchema.safeParse({
      ...manifest,
      changedPaths: [...manifest.changedPaths, manifest.changedPaths[0]],
    }).success).toBe(false);

    const defectOracle = loaded.oracle;
    expect(OracleSchema.safeParse({ ...defectOracle, defects: [] }).success).toBe(false);
    expect(OracleSchema.safeParse({ ...defectOracle, clean: {
      rationale: 'This clean block is invalid on a defect case.',
      filesReviewed: manifest.changedPaths,
      checks: ['none'],
    } }).success).toBe(false);
  });

  it('reports fixture digest mismatch when a snapshot byte changes', () => {
    const candidateFile = path.join(tmp, loaded.manifest.fixture.candidateDir, 'src', 'cli.ts');
    fs.appendFileSync(candidateFile, '\n// tampered\n');
    const problems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('fixture digest mismatch'))).toBe(true);
  });

  it('accepts an additions-only fixture with no base directory after checkout', () => {
    const additions = loadAllCases(tmp).find((c) => c.manifest.id === 'clean-accuracy-harness')!;
    const baseDir = path.join(tmp, additions.manifest.fixture.baseDir);
    fs.rmSync(baseDir, { recursive: true, force: true });
    expect(validateCase(additions, tmp, { verifyPatches: true })).toEqual([]);
  });

  it('reports a missing base directory when a changed path needs a base snapshot', () => {
    const baseDir = path.join(tmp, loaded.manifest.fixture.baseDir);
    fs.rmSync(baseDir, { recursive: true, force: true });
    const problems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('fixture base directory is missing for changed path'))).toBe(true);
  });

  it('reports an extra file in the fixture directory', () => {
    fs.writeFileSync(path.join(tmp, 'fixtures', loaded.manifest.fixture.id, 'extra.txt'), 'extra');
    const problems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('fixture directory must contain only'))).toBe(true);
  });

  it('reports a candidate patch that no longer applies cleanly', () => {
    const baseFile = path.join(tmp, loaded.manifest.fixture.baseDir, 'src', 'cli.ts');
    fs.writeFileSync(baseFile, 'export const tampered = true;\n');
    const problems = verifyPatchApplication(loaded, tmp);
    expect(problems.length).toBeGreaterThan(0);
  });

  it('detects future regression test names leaked into the candidate snapshot or patch', () => {
    const ref = loaded.oracle.defects[0].regressionReferences[0];

    const candidateFile = path.join(tmp, loaded.manifest.fixture.candidateDir, 'src', 'cli.ts');
    fs.appendFileSync(candidateFile, `\n// ${ref.testName}\n`);
    const snapshotProblems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(snapshotProblems.some((p) => p.includes('leak: candidate snapshot contains future test name'))).toBe(true);

    const patchFile = path.join(tmp, loaded.manifest.fixture.candidatePatch);
    fs.appendFileSync(patchFile, `\n+// ${ref.testName}\n`);
    const patchProblems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(patchProblems.some((p) => p.includes('leak: candidate.patch contains future test name'))).toBe(true);
  });

  it('detects a fix commit SHA leaked into the candidate patch', () => {
    const fixCommit = loaded.oracle.defects[0].fixCommit;
    fs.appendFileSync(path.join(tmp, loaded.manifest.fixture.candidatePatch), `\n${fixCommit}\n`);
    const problems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('leak: candidate.patch contains fix commit id'))).toBe(true);
  });

  it('detects oracle labels, fix commits, test names and issue URLs leaked into requirements', () => {
    const defect = loaded.oracle.defects[0];
    const testName = defect.regressionReferences[0].testName;
    const issueRef = loaded.manifest.source.issueRefs[0];
    const tampered: LoadedCase = {
      ...loaded,
      manifest: {
        ...loaded.manifest,
        requirements: [
          defect.title,
          defect.id,
          defect.fixCommit,
          testName,
          issueRef,
        ],
      },
    };
    const problems = validateCase(tampered, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('leak: requirements contain defect id'))).toBe(true);
    expect(problems.some((p) => p.includes('leak: requirements contain defect title'))).toBe(true);
    expect(problems.some((p) => p.includes('leak: requirements contain fix commit'))).toBe(true);
    expect(problems.some((p) => p.includes('leak: requirements contain future test name'))).toBe(true);
    expect(problems.some((p) => p.includes('leak: requirements contain curator issue reference'))).toBe(true);
  });

  it('requires exact changed-path matches in candidate and fix patches', () => {
    const tamperedManifest = { ...loaded.manifest, changedPaths: ['src/cli.t'] };
    const candidateProblems = validateCase({ ...loaded, manifest: tamperedManifest }, tmp, { verifyPatches: false });
    expect(candidateProblems.some((p) => p.includes('candidate.patch does not mention changed path src/cli.t'))).toBe(true);

    const truncatedPath = 'tests/agent-cli.test.t';
    const tamperedOracle: Oracle = {
      ...loaded.oracle,
      defects: loaded.oracle.defects.map((d) => ({
        ...d,
        regressionReferences: d.regressionReferences.map((r) => ({ ...r, path: truncatedPath })),
      })),
    };
    const fixProblems = validateCase({ ...loaded, oracle: tamperedOracle }, tmp, { verifyPatches: false });
    expect(fixProblems.some((p) => p.includes(`fix patch does not touch regression test path ${truncatedPath}`))).toBe(true);
  });

  it('reports a missing fix patch and a fix patch placed inside fixture input', () => {
    const defect = loaded.oracle.defects[0];
    fs.rmSync(path.join(tmp, defect.fixPatch));
    const missingProblems = validateCase(loaded, tmp, { verifyPatches: false });
    expect(missingProblems.some((p) => p.includes('is missing'))).toBe(true);

    const insideFixture = path.join(tmp, loaded.manifest.fixture.candidateDir, 'fix.patch');
    fs.writeFileSync(insideFixture, 'diff --git a/x b/x\n');
    const tamperedOracle: Oracle = {
      ...loaded.oracle,
      defects: loaded.oracle.defects.map((d) => ({ ...d, fixPatch: 'fixtures/agent-cli-forwarding/candidate/fix.patch' })),
    };
    const insideProblems = validateCase({ ...loaded, oracle: tamperedOracle }, tmp, { verifyPatches: false });
    expect(insideProblems.some((p) => p.includes('fixPatch must live under oracle/'))).toBe(true);
    expect(insideProblems.some((p) => p.includes('fix patch must not live inside fixture input'))).toBe(true);
  });

  it('reports a missing regression test name in the fix patch', () => {
    const defect = loaded.oracle.defects[0];
    const tamperedOracle: Oracle = {
      ...loaded.oracle,
      defects: loaded.oracle.defects.map((d) => ({
        ...d,
        regressionReferences: d.regressionReferences.map((r) => ({
          ...r,
          testName: 'this test is not in the fix patch',
        })),
      })),
    };
    const problems = validateCase({ ...loaded, oracle: tamperedOracle }, tmp, { verifyPatches: false });
    expect(problems.some((p) => p.includes('fix patch does not add regression test'))).toBe(true);
  });

  it('reports a series split across different splits', () => {
    const manifestFile = path.join(tmp, 'cases', 'clean-update-cli.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
    manifest.split = 'holdout';
    manifest.series = 'guard-cli-providers';
    writeJson(manifestFile, manifest);
    const result = validateCorpus(tmp, { verifyPatches: false });
    expect(result.problems.some((p) => p.includes('series guard-cli-providers is split across'))).toBe(true);
  });

  it('rejects malformed JSON schemas through the loaders', () => {
    const manifestFile = path.join(tmp, 'cases', 'agent-cli-forwarding.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
    manifest.defects = [];
    writeJson(manifestFile, manifest);
    expect(() => loadCaseManifest('agent-cli-forwarding', tmp)).toThrow(/is invalid/);

    const oracleFile = path.join(tmp, 'oracle', 'agent-cli-forwarding.json');
    const oracle = JSON.parse(fs.readFileSync(oracleFile, 'utf-8'));
    oracle.verdict = 'clean';
    writeJson(oracleFile, oracle);
    expect(() => loadOracle('agent-cli-forwarding', tmp)).toThrow(/is invalid/);
  });

  it('computes a deterministic fixture digest', () => {
    const fixtureDir = path.join(tmp, 'fixtures', loaded.manifest.fixture.id);
    const first = fixtureDigest(fixtureDir);
    expect(fixtureDigest(fixtureDir)).toBe(first);
    expect(first).toBe(loaded.manifest.fixture.sha256);
  });
});
