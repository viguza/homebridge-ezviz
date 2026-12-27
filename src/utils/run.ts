import { execFile } from 'child_process';

export interface RunOptions {
  /** Written to the program's stdin. */
  input?: Buffer;
  timeout?: number;
  /** Return the output even when the program fails. */
  allowFailure?: boolean;
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
}

// Enough for any picture. Node's default is 1 MB, which a 2K+ camera's can exceed.
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;

/** Runs a program to the end and returns what it wrote. */
export function run(path: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const { input, timeout, allowFailure = false } = options;
  return new Promise((resolve, reject) => {
    const settings = { encoding: 'buffer', timeout, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES } as const;
    const child = execFile(path, args, settings, (error, stdout, stderr) => {
      if (error && !allowFailure) {
        if (error.killed && timeout) {
          error.message = `Timed out after ${timeout} ms: ${error.message}`;
        }
        reject(error);
      } else {
        resolve({ stdout, stderr: stderr.toString() });
      }
    });
    // ffmpeg can stop reading before the end, having found the picture it needs.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}
