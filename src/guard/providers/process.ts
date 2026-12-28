/**
 * Portable process runner for CLI providers.
 *
 * Uses spawn() with shell:false and argv arrays, so paths with spaces/Unicode
 * work on Windows, macOS and Linux and no user data is interpreted by a shell.
 */

import { spawn } from 'child_process';
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from './types';

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export const runProcess: ProcessRunner = (
  command: string,
  args: string[],
  options: ProcessRunOptions = {},
): Promise<ProcessRunResult> => {
  if (options.signal?.aborted) {
    return Promise.resolve({ status: null, stdout: '', stderr: '', aborted: true });
  }

  return new Promise<ProcessRunResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let sizeError = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        status: null,
        stdout: '',
        stderr: '',
        error: err as Error & { code?: string },
      });
      return;
    }

    const finish = (result: ProcessRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const terminate = (): void => {
      if (settled) return;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, 500);
        killTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs);
      timer.unref?.();
    }

    const append = (current: string, chunk: Buffer | string): string => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const next = current + text;
      if (Buffer.byteLength(next, 'utf8') > maxBuffer) {
        sizeError = true;
        terminate();
        return next.slice(0, maxBuffer);
      }
      return next;
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = append(stderr, chunk);
    });
    // Ignore EPIPE when a fast-exiting child closes stdin before we finish writing.
    child.stdin?.on('error', () => {
      /* ignore */
    });

    if (options.input !== undefined) {
      child.stdin?.end(options.input, 'utf8');
    } else {
      child.stdin?.end();
    }

    child.on('error', (err: Error & { code?: string }) => {
      finish({
        status: null,
        stdout,
        stderr,
        error: err,
        timedOut,
        aborted,
      });
    });

    child.on('close', (status: number | null) => {
      finish({
        status,
        stdout,
        stderr,
        error: sizeError
          ? Object.assign(new Error(`process output exceeded ${maxBuffer} bytes`), { code: 'ETOOLARGE' })
          : undefined,
        timedOut,
        aborted,
      });
    });
  });
};

/** Default runner; exported so callers can inject a fake. */
export const defaultProcessRunner: ProcessRunner = runProcess;
