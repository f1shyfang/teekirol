import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One JSON document on local disk, replaced atomically.
 *
 * The pilot runs against PostgreSQL for every case record. The two things it also keeps
 * here are state that has no table yet — browser chat sessions and the verification
 * metadata C keeps outside the shared `verification` document — so a process restart does
 * not lose a conversation or a challenge binding. It is a local pilot aid, not a
 * production store: single writer, no locking across processes, no retention.
 *
 * Fail closed: a file that exists but does not parse raises instead of being treated as
 * empty, because starting empty would silently forget a linked case.
 */
export interface DurableJsonOptions<T> {
  readonly filePath: string;
  /** Validate the parsed value; throw with a readable reason when it is not usable. */
  readonly parse: (value: unknown) => T;
  readonly empty: () => T;
}

export class DurableJsonFile<T> {
  private cached: T | null = null;

  constructor(private readonly options: DurableJsonOptions<T>) {
    if (options.filePath.trim() === '') throw new TypeError('durable json: filePath must not be empty');
  }

  get filePath(): string {
    return this.options.filePath;
  }

  read(): T {
    if (this.cached !== null) return this.cached;
    if (!existsSync(this.options.filePath)) {
      this.cached = this.options.empty();
      return this.cached;
    }
    const text = readFileSync(this.options.filePath, 'utf8');
    if (text.trim() === '') {
      this.cached = this.options.empty();
      return this.cached;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `durable json: ${this.options.filePath} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    this.cached = this.options.parse(parsed);
    return this.cached;
  }

  write(value: T): void {
    mkdirSync(dirname(this.options.filePath), { recursive: true });
    const temporary = `${this.options.filePath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, this.options.filePath);
    this.cached = value;
  }

  update(change: (current: T) => T): T {
    const next = change(this.read());
    this.write(next);
    return next;
  }
}
