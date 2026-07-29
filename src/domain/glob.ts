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
// `**/.env*/**` / `.env*/**` は `.env` が「ファイルではなくディレクトリ」だった場合の子孫
// (例: `src/.env/credentials`)を捕捉する — `.env*` 自体はエントリそのものにしかマッチしない。
// `.git` (末尾 `/**` なし) は worktree/submodule レイアウトで `.git` がファイルになるケースを
// 捕捉する。
export const DEFAULT_FORBIDDEN_GLOBS = [
  '.git', '.git/**', '**/.env*', '**/.env*/**', '.env*', '.env*/**', 'orchestrator/**'
];

// Filesystem-equivalence-aware fold for forbidden-path comparisons. A case-insensitive
// volume (APFS default, core.ignorecase=true) treats `src/.ENV` as `src/.env`, and
// Unicode NFKC compatibility decomposition folds look-alike code points (`ſ`→`s`,
// `ﬆ`→`st`, `ß`→`ss`, ligatures like `ﬁ`/`ﬂ`/`ﬀ`) to their plain ASCII equivalents —
// `String.prototype.toLowerCase()` does neither of these, so a raw glob match against
// the model-supplied string is not sufficient to keep a builder or fixture out of a
// forbidden path on such a filesystem.
export function foldPath(value: string): string {
  return value.normalize('NFKC').toLowerCase().split('ß').join('ss').split('ẞ').join('ss');
}

// Filesystem-equivalence-aware forbidden check, shared by every call site that must
// keep a builder or fixture out of a forbidden path (builder-tools write/read,
// checkpoint commit-scope check, fixture apply). Folds BOTH the path and the patterns
// (an unfolded pattern like `src/SECRETS/**` must still catch `src/secrets/a.txt`) and
// also matches the raw, unfolded forms so nothing that matched before stops matching —
// this is a strict widening over a plain `matchesAny` call.
//
// Trade-off, accepted deliberately: on a case-SENSITIVE filesystem this can reject a
// genuinely distinct path (e.g. `Orchestrator/x` vs. forbidden `orchestrator/**`).
// That is the safe direction to err in for a security boundary.
export function isForbiddenPath(path: string, forbidden: string[]): boolean {
  if (matchesAny(path, forbidden)) return true;
  const folded = foldPath(path);
  return matchesAny(folded, forbidden.map(foldPath));
}

// a subsumes b iff every concrete path matched by b is also matched by a.
// Segment-wise recursion over the * / ** dialect used by globToRegExp.
export function globSubsumes(a: string, b: string): boolean {
  return subsume(a.split('/'), b.split('/'));
}

function subsume(a: string[], b: string[]): boolean {
  if (a.length === 0) return b.length === 0;
  const [ah, ...arest] = a;
  if (ah === '**') {
    // ** matches zero-or-more b segments; a's tail must subsume some suffix of b
    for (let i = 0; i <= b.length; i++) {
      if (subsume(arest, b.slice(i))) return true;
    }
    return false;
  }
  if (b.length === 0) return false;
  const [bh, ...brest] = b;
  if (bh === '**') return false;            // ** on b cannot be subsumed by a single a-segment
  if (!segmentSubsumes(ah, bh)) return false;
  return subsume(arest, brest);
}

// Does single-segment glob `a` match every string that single-segment glob `b` can produce?
function segmentSubsumes(a: string, b: string): boolean {
  if (a === '*') return true;               // * covers any single segment (no separators)
  if (b === '*') return a === '*';          // only * subsumes *
  // literal or *-containing pattern: a subsumes b iff a's regex matches every expansion of b.
  // Sound (may be conservative): treat b's '*' as a literal probe and also require a to match b verbatim.
  const aRe = segRe(a);
  if (!aRe.test(b)) return false;
  // if b has no wildcard, verbatim match is sufficient
  if (!b.includes('*')) return true;
  // b has '*': ensure a also has a compatible wildcard in the same place (conservative: equal patterns)
  return a === b;
}

function segRe(seg: string): RegExp {
  const escaped = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}
