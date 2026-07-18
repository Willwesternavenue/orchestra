// @ts-nocheck
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type OrchestratorConfig = {
  schema_version: string;
  project_root: string;
  storage: {
    home_dir: string;
    database_filename: string;
    home_path: string;
    database_path: string;
  };
  runtime: Record<string, number>;
  currency: {
    billing_currency: string;
    provider_currency: string;
    usd_jpy_rate: number;
    rate_source: string;
  };
};

export function loadConfig(options: { cwd?: string; configPath?: string; homeDir?: string; databasePath?: string } = {}): OrchestratorConfig {
  const cwd = resolve(options.cwd ?? process.cwd());
  const configPath = resolve(
    options.configPath ?? process.env.ORCH_CONFIG ?? resolve(cwd, 'config/default.json')
  );

  if (!existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  if (raw?.runtime?.max_concurrent_writers !== 1) {
    throw new Error('M0 requires runtime.max_concurrent_writers to be exactly 1');
  }
  if (!(raw?.currency?.usd_jpy_rate > 0)) {
    throw new Error('currency.usd_jpy_rate must be greater than zero');
  }

  const configuredHome = options.homeDir ?? process.env.ORCH_HOME ?? raw.storage.home_dir;
  const homePath = resolve(cwd, configuredHome);
  const databasePath = options.databasePath
    ? resolve(options.databasePath)
    : process.env.ORCH_DB_PATH
      ? resolve(process.env.ORCH_DB_PATH)
      : resolve(homePath, raw.storage.database_filename);

  return {
    ...raw,
    project_root: cwd,
    storage: {
      ...raw.storage,
      home_path: homePath,
      database_path: databasePath
    }
  };
}
