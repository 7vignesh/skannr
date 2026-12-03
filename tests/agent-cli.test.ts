import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');

describe('skannr agent subcommand', () => {
  let dir: string;
  let root: string;
  let preload: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-agent-cli-'));
    root = path.join(dir, 'project with spaces');
    fs.mkdirSync(path.join(root, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'auth', 'a.ts'), 'export function login() { return true; }');
    fs.writeFileSync(path.join(root, 'src', 'auth', 'b.ts'), 'export function logout() { return false; }');
    preload = path.join(dir, 'gemini-stub.mjs');
    const sdk = require.resolve('@google/generative-ai');
    fs.writeFileSync(preload, `
      import cjs from ${JSON.stringify(pathToFileURL(sdk).href)};
      import { GoogleGenerativeAI } from ${JSON.stringify(pathToFileURL(sdk.replace(/\.js$/, '.mjs')).href)};
      globalThis.fetch = () => { throw new Error('network disabled in test'); };
      for (const Agent of [GoogleGenerativeAI, cjs.GoogleGenerativeAI]) {
        Agent.prototype.getGenerativeModel = function (params) {
          if (this.apiKey !== 'test-key') throw new Error('wrong API key');
          console.log('TEST_MODEL=' + params.model);
          return { startChat: () => ({ sendMessage: async (context) => {
            console.log('TEST_CONTEXT=' + JSON.stringify(context));
            return { response: { functionCalls: () => undefined, text: () => 'stub answer' } };
          } }) };
        };
      }
    `);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[], apiKey = 'test-key') {
    return spawnSync(process.execPath, ['--import', pathToFileURL(require.resolve('tsx')).href, '--import', pathToFileURL(preload).href, CLI, 'agent', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      input: '',
      env: { ...process.env, GEMINI_API_KEY: apiKey, HOME: dir, USERPROFILE: dir },
      timeout: 120_000,
    });
  }

  it('starts an interactive session by default, forwarding --root and --limit', () => {
    const r = run(['--root', root, '--limit', '1']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Ready for questions!');
    expect(r.stdout).toContain('Analyzed 1 files');
    const mapping = JSON.parse(fs.readFileSync(path.join(root, 'code-analyzer.mapping.json'), 'utf-8'));
    expect(mapping.rootPath).toBe(root);
    expect(Object.keys(mapping.files)).toHaveLength(1);
  });

  it('forwards question, model and explicit API key into the single-question session', () => {
    const question = 'where is login()? "$500"';
    const r = run(['--root', root, '--question', question, '--limit', '1', '--model', 'test-model', '--api-key', 'test-key'], '');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('TEST_MODEL=test-model');
    expect(r.stdout).toContain('Found 1 relevant files');
    expect(r.stdout).toContain('stub answer');
    expect(r.stdout).not.toContain('Ready for questions!');
    const contextLine = r.stdout.split('\n').find(line => line.startsWith('TEST_CONTEXT='))!;
    expect(JSON.parse(contextLine.slice('TEST_CONTEXT='.length))).toContain(question);
  });

  it('honors --interactive even when a question is supplied', () => {
    const r = run(['--root', root, '--question', 'login', '-i']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Ready for questions!');
    expect(r.stdout).not.toContain('TEST_CONTEXT=');
  });

  it('reports a missing key instead of the missing-mode error', () => {
    const r = run(['--root', root], '');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No Gemini API key');
    expect(r.stderr).not.toContain('Provide --question');
  });

  it.each(['0', '-1', 'abc', '1.5', '2oops', '1e21'])('rejects invalid --limit %s', (limit) => {
    const r = run(['--limit', limit]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('must be a positive integer');
  });

  it('lists the forwarded options in --help', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    for (const flag of ['--question', '--interactive', '--limit', '--model', '--api-key']) {
      expect(r.stdout).toContain(flag);
    }
  });
});
