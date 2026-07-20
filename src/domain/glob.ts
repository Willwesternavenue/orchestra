// @ts-nocheck

const REGEX_SPECIALS = /[.+?^${}()|[\]\\]/g;

export function globToRegExp(pattern: string): RegExp {
  const parts = pattern.split('/');
  let source = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const last = i === parts.length - 1;
    if (part === '**') {
      source += last ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    source += part.replace(REGEX_SPECIALS, '\\$&').replace(/\*/g, '[^/]*');
    if (!last) source += '/';
  }
  return new RegExp(`^${source}$`);
}

export function matchesGlob(path: string, pattern: string): boolean {
  return globToRegExp(pattern).test(path);
}

export function matchesAny(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesGlob(path, pattern));
}

// セキュリティ境界: 全タスクで共有される書き込み禁止 glob。
// `**/.env*` はネストした .env(例: config/.env)を、`.env*` はルート直下の .env を捕捉する。
export const DEFAULT_FORBIDDEN_GLOBS = ['.git/**', '**/.env*', '.env*', 'orchestrator/**'];
