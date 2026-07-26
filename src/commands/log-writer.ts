import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WriteStream } from 'node:fs';

export class CommandLogWriter {
  private readonly stdoutStream: WriteStream;
  private readonly stderrStream: WriteStream;
  private readonly stdoutPath: string;
  private readonly stderrPath: string;
  private readonly maxBytes: number;
  private readonly onLimit: () => void;
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private limitFired = false;
  private streamError: Error | null = null;

  constructor(opts: { dir: string; baseName: string; maxBytes: number; onLimit: () => void }) {
    mkdirSync(opts.dir, { recursive: true });
    this.stdoutPath = join(opts.dir, `${opts.baseName}.stdout.log`);
    this.stderrPath = join(opts.dir, `${opts.baseName}.stderr.log`);
    this.stdoutStream = createWriteStream(this.stdoutPath);
    this.stderrStream = createWriteStream(this.stderrPath);
    // createWriteStream can emit 'error' on open/write failure. An unhandled
    // 'error' event on a stream would throw and crash the process, so capture
    // the first error here instead of letting it propagate uncaught.
    this.stdoutStream.on('error', (err) => this.recordStreamError(err));
    this.stderrStream.on('error', (err) => this.recordStreamError(err));
    this.maxBytes = opts.maxBytes;
    this.onLimit = opts.onLimit;
  }

  private recordStreamError(err: Error): void {
    if (!this.streamError) this.streamError = err;
  }

  private checkLimit(): void {
    if (!this.limitFired && this.stdoutBytes + this.stderrBytes > this.maxBytes) {
      this.limitFired = true;
      this.onLimit();
    }
  }

  writeStdout(chunk: Buffer): void {
    this.stdoutBytes += chunk.length;
    this.stdoutStream.write(chunk);
    this.checkLimit();
  }

  writeStderr(chunk: Buffer): void {
    this.stderrBytes += chunk.length;
    this.stderrStream.write(chunk);
    this.checkLimit();
  }

  close(): Promise<{ stdout_path: string; stderr_path: string; stdout_bytes: number; stderr_bytes: number }> {
    const finish = (stream: WriteStream) => new Promise<void>((resolve) => stream.end(() => resolve()));
    return Promise.all([finish(this.stdoutStream), finish(this.stderrStream)]).then(() => ({
      stdout_path: this.stdoutPath,
      stderr_path: this.stderrPath,
      stdout_bytes: this.stdoutBytes,
      stderr_bytes: this.stderrBytes
    }));
  }
}
