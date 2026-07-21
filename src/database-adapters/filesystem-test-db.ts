import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseContext, DatabaseState } from '../types.js';
import type { TestDatabaseAdapter } from './test-database-adapter.js';

type MigrationFile = { id: string; schema_version: string; seed?: Record<string, unknown> };

export class FilesystemTestDb implements TestDatabaseAdapter {
  private dbDir(ctx: DatabaseContext): string {
    return join(ctx.repositoryPath, '.orchestrator-test-db');
  }

  private readMigrations(ctx: DatabaseContext): MigrationFile[] {
    const dir = join(ctx.repositoryPath, 'migrations');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
      .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as MigrationFile);
  }

  private apply(ctx: DatabaseContext, migrations: MigrationFile[]): DatabaseState {
    const dir = this.dbDir(ctx);
    mkdirSync(dir, { recursive: true });
    const schemaVersion = migrations.length > 0 ? migrations[migrations.length - 1].schema_version : 'empty';
    const applied = migrations.map((m) => m.id);
    const data = migrations.reduce<Record<string, unknown>>((acc, m) => ({ ...acc, ...(m.seed ?? {}) }), {});
    writeFileSync(join(dir, 'schema-version.txt'), schemaVersion);
    writeFileSync(join(dir, 'applied-migrations.json'), JSON.stringify(applied, null, 2));
    writeFileSync(join(dir, 'data.json'), JSON.stringify(data, null, 2));
    return { schemaVersion, appliedMigrations: applied };
  }

  async provision(ctx: DatabaseContext): Promise<DatabaseState> {
    return this.apply(ctx, this.readMigrations(ctx));
  }

  async resetFromMigrations(ctx: DatabaseContext, _commitSha: string): Promise<DatabaseState> {
    rmSync(this.dbDir(ctx), { recursive: true, force: true });
    return this.apply(ctx, this.readMigrations(ctx));
  }

  async destroy(ctx: DatabaseContext): Promise<void> {
    rmSync(this.dbDir(ctx), { recursive: true, force: true });
  }

  async currentSchemaVersion(ctx: DatabaseContext): Promise<string | null> {
    const path = join(this.dbDir(ctx), 'schema-version.txt');
    if (!existsSync(path)) return null;
    return readFileSync(path, 'utf8').trim();
  }
}
