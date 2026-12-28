/**
 * R1.b prerequisite #17: telemetry is strictly opt-in. Existing deferred
 * first-run preference files must never self-enable after 7 days, and nothing
 * is sent unless the user explicitly enabled telemetry.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';

jest.mock('https', () => ({ request: jest.fn() }));
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(),
}));

type TelemetryModule = typeof import('../src/telemetry');

describe('telemetry opt-in (#17)', () => {
  let home: string;
  let errorSpy: jest.SpyInstance;
  const requestMock = https.request as unknown as jest.Mock;
  const homedirMock = os.homedir as unknown as jest.Mock;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-tel-home-'));
    homedirMock.mockReturnValue(home);
    requestMock.mockReset();
    requestMock.mockImplementation(((_options: unknown, callback?: (res: { resume: () => void }) => void) => {
      const req = {
        on: jest.fn(),
        write: jest.fn(),
        end: jest.fn(() => {
          callback?.({ resume: jest.fn() });
        }),
      };
      return req;
    }) as unknown as typeof https.request);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (errorSpy) errorSpy.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function loadTelemetry(): TelemetryModule {
    let mod: TelemetryModule | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      mod = require('../src/telemetry') as TelemetryModule;
    });
    return mod!;
  }

  function writeConfig(config: unknown): void {
    fs.mkdirSync(path.join(home, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(home, '.skannr', 'config.json'), JSON.stringify(config));
  }

  function readConfig(): { enabled: boolean; anonymousId: string; askedAt: string; explicitOptOut?: boolean } {
    return JSON.parse(fs.readFileSync(path.join(home, '.skannr', 'config.json'), 'utf-8'));
  }

  it('does not auto-enable an old deferred first-run config after 8 days', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    writeConfig({
      enabled: false,
      anonymousId: 'anon-1',
      askedAt: eightDaysAgo,
      explicitOptOut: false,
    });
    const telemetry = loadTelemetry();
    telemetry.maybeApplyDeferredTelemetryOptIn();
    expect(readConfig().enabled).toBe(false);
    telemetry.track('question', { json: false });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('records opt-out on the first-run banner and never sends anything', () => {
    const telemetry = loadTelemetry();
    telemetry.askTelemetryConsent();
    const saved = readConfig();
    expect(saved.enabled).toBe(false);
    expect(saved.explicitOptOut).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Telemetry is off unless you explicitly enable it/i));
    telemetry.maybeApplyDeferredTelemetryOptIn();
    expect(readConfig().enabled).toBe(false);
    telemetry.track('question', { json: true });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('sends only after explicit opt-in and stops after explicit opt-out', () => {
    writeConfig({
      enabled: false,
      anonymousId: 'anon-2',
      askedAt: new Date().toISOString(),
      explicitOptOut: true,
    });
    const telemetry = loadTelemetry();
    telemetry.track('question', {});
    expect(requestMock).not.toHaveBeenCalled();

    telemetry.setTelemetryExplicit(true);
    expect(readConfig()).toMatchObject({ enabled: true, explicitOptOut: false });
    telemetry.track('question', { json: false });
    expect(requestMock).toHaveBeenCalledTimes(1);

    telemetry.setTelemetryExplicit(false);
    expect(readConfig()).toMatchObject({ enabled: false, explicitOptOut: true });
    telemetry.track('question', {});
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});
