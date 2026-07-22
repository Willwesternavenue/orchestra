export class OrchestratorError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'OrchestratorError';
    this.code = code;
    this.details = details ?? null;
  }

  override toString(): string {
    return `${this.name} [${this.code}]: ${this.message}`;
  }
}
