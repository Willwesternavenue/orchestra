import { OrchestratorError } from '../domain/errors.js';
import type { DatabaseContext, DatabaseState } from '../types.js';
import { FilesystemTestDb } from './filesystem-test-db.js';

export interface TestDatabaseAdapter {
  provision(ctx: DatabaseContext): Promise<DatabaseState>;
  resetFromMigrations(ctx: DatabaseContext, commitSha: string): Promise<DatabaseState>;
  destroy(ctx: DatabaseContext): Promise<void>;
  currentSchemaVersion(ctx: DatabaseContext): Promise<string | null>;
}

export function createDatabaseAdapter(name: string): TestDatabaseAdapter {
  if (name === 'filesystem-test-db') return new FilesystemTestDb();
  throw new OrchestratorError('ROLLBACK_DB_RESET_FAILED', `Unknown database adapter: ${name}`);
}
