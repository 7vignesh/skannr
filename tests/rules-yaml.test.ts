/**
 * R1.b prerequisite #46: `.skannr/rules.yaml` and `.skannr/rules.yml` are
 * loaded and validated instead of being silently ignored.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadRules } from '../src/guard/rules-loader';

const RULE = {
  id: 'no-any-type',
  description: 'Do not use any',
  severity: 'high',
  fixable: true,
  category: 'type-safety',
};

function repoWith(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-rules-yaml-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  return root;
}

describe('YAML rules loading (#46)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const make = (files: Record<string, string>): string => {
    const root = repoWith(files);
    dirs.push(root);
    return root;
  };

  it('loads .skannr/rules.yaml', () => {
    const root = make({
      '.skannr/rules.yaml': [
        'rules:',
        `  - id: ${RULE.id}`,
        `    description: ${RULE.description}`,
        `    severity: ${RULE.severity}`,
        `    fixable: ${RULE.fixable}`,
        `    category: ${RULE.category}`,
      ].join('\n'),
    });
    expect(loadRules(root)).toEqual([RULE]);
  });

  it('loads .skannr/rules.yml', () => {
    const root = make({
      '.skannr/rules.yml': [
        'rules:',
        '  - id: no-console-log',
        '    description: "Remove console.log statements"',
        '    severity: medium',
        '    fixable: false',
        "    category: 'code-quality'",
      ].join('\n'),
    });
    expect(loadRules(root)).toEqual([{
      id: 'no-console-log',
      description: 'Remove console.log statements',
      severity: 'medium',
      fixable: false,
      category: 'code-quality',
    }]);
  });

  it('keeps JSON rules and JSON precedence unchanged', () => {
    const root = make({
      '.skannr/rules.json': JSON.stringify({ rules: [{ ...RULE, id: 'from-json' }] }),
      '.skannr/rules.yaml': `rules:\n  - id: from-yaml\n    description: y\n    severity: low\n    fixable: false\n    category: c\n`,
    });
    expect(loadRules(root).map((r) => r.id)).toEqual(['from-json']);
  });

  it('reports invalid YAML syntax with a clear parse error', () => {
    const root = make({ '.skannr/rules.yaml': 'rules:\n  - id: [unclosed\n' });
    expect(() => loadRules(root)).toThrow(/Failed to parse rules file as YAML/);
    expect(() => loadRules(root)).toThrow(/rules\.yaml/);
  });

  it('validates the schema after YAML parsing', () => {
    const root = make({ '.skannr/rules.yml': 'rules:\n  - id: missing-fields\n' });
    expect(() => loadRules(root)).toThrow(/Invalid rules file/);
    expect(() => loadRules(root)).toThrow(/description/);
  });

  it('still reports invalid JSON rules unchanged', () => {
    const root = make({ '.skannr/rules.json': '{oops' });
    expect(() => loadRules(root)).toThrow(/Failed to parse rules file as JSON/);
  });
});
