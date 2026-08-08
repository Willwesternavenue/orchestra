// @ts-nocheck

// §15.1 の共通エラー分類。Phase 0A のテンプレート(Node/TypeScript)で実際に判定できる
// ものだけを規則化し、残りは UNKNOWN に落とす。AI は使わない(§3.4)。
export const ERROR_CLASSES = [
  'SYNTAX_ERROR', 'TYPE_ERROR', 'BUILD_ERROR', 'DEPENDENCY_ERROR',
  'UNIT_TEST_FAILURE', 'INTEGRATION_TEST_FAILURE', 'E2E_FAILURE', 'FLAKY_TEST',
  'VISUAL_MISMATCH', 'MIGRATION_ERROR', 'AUTH_CONFIG_ERROR', 'EXTERNAL_API_ERROR',
  'MODEL_PROVIDER_ERROR', 'SECURITY_ERROR', 'SECRET_DETECTED', 'SPEC_CONFLICT',
  'COST_LIMIT', 'TIMEOUT', 'PERMISSION_VIOLATION', 'UNKNOWN'
];

function firstMatchingLine(text: string, pattern: RegExp): string | null {
  for (const line of text.split('\n')) {
    if (pattern.test(line)) return line.trim();
  }
  return null;
}

function firstMeaningfulLine(...texts: string[]): string {
  for (const text of texts) {
    for (const line of (text ?? '').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return '';
}

// 判定は上から順、最初に一致した分類を返す。この順序が仕様である
// (例: タイムアウトした実行が assertion も出していれば TIMEOUT が勝つ)。
export function classifyFailure(input: {
  errorCode: string | null;
  commandId: string;
  status: string;
  stdout: string;
  stderr: string;
}): { errorClass: string; message: string } {
  const { errorCode, commandId, status } = input;
  const stdout = input.stdout ?? '';
  const stderr = input.stderr ?? '';
  const both = `${stderr}\n${stdout}`;

  const decide = (errorClass: string, message: string) => ({
    errorClass,
    message: message || `${errorClass} (${commandId})`
  });

  if (status === 'TIMED_OUT' || errorCode === 'COMMAND_TIMEOUT') {
    return decide('TIMEOUT', `command ${commandId} timed out`);
  }
  if (errorCode === 'COST_LIMIT') {
    return decide('COST_LIMIT', 'cost hard limit reached');
  }
  if (status === 'BUILDER_ERROR' || errorCode === 'MODEL_PROVIDER_ERROR') {
    return decide('MODEL_PROVIDER_ERROR', firstMeaningfulLine(stderr, stdout) || 'model provider error');
  }
  if (
    status === 'DENIED' ||
    errorCode === 'COMMAND_NOT_ALLOWED' ||
    errorCode === 'WORKSPACE_PATH_ESCAPE' ||
    /outside allowed write scope|Path is forbidden|not in policy/i.test(both)
  ) {
    return decide('PERMISSION_VIOLATION', firstMeaningfulLine(stderr, stdout) || `denied: ${commandId}`);
  }
  const syntax = firstMatchingLine(both, /SyntaxError/);
  if (syntax) return decide('SYNTAX_ERROR', syntax);
  const typeErr = firstMatchingLine(both, /TypeError|error TS\d+/);
  if (typeErr) return decide('TYPE_ERROR', typeErr);
  const dependency = firstMatchingLine(both, /Cannot find module|ERR_MODULE_NOT_FOUND|npm ERR!/);
  if (dependency) return decide('DEPENDENCY_ERROR', dependency);
  if (/migrat/i.test(commandId) || /migration .* failed/i.test(both)) {
    return decide('MIGRATION_ERROR', firstMeaningfulLine(stderr, stdout) || 'migration failed');
  }
  // firstMatchingLine は行ごとに評価するので ^ は各行の先頭に一致する
  const testFailure = firstMatchingLine(both, /AssertionError|^not ok |^# fail [1-9]/);
  if (testFailure) return decide('UNIT_TEST_FAILURE', testFailure);
  if (/build|compile|typecheck/i.test(commandId)) {
    return decide('BUILD_ERROR', firstMeaningfulLine(stderr, stdout) || `build failed: ${commandId}`);
  }
  return decide('UNKNOWN', firstMeaningfulLine(stderr, stdout) || `unclassified failure: ${commandId}`);
}
