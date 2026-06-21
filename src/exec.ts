import { execFile } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  /** Extra environment variables merged over process.env. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Max bytes of stdout/stderr to buffer. */
  maxBuffer?: number;
}

/**
 * Run a binary with explicit argv (no shell) and resolve with the result.
 * Never rejects on a non-zero exit code — callers inspect `code`.
 */
export function run(file: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        timeout: opts.timeoutMs ?? 600_000,
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === "number"
            ? Number((error as { code: number }).code)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}
