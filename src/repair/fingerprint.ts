// @ts-nocheck
import { createHash } from 'node:crypto';

// §15.2: 同一エラー判定に使う指紋。可変値は必ず除去する。
// 行番号・列番号は「常に完全除去」— ここが甘いと、1行ずれただけの同じバグを
// 別エラーと誤認し、再発停止(§15.3)が機能しなくなる。
export function normalizeMessage(raw: string): string {
  let text = String(raw ?? '');
  text = text.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<TS>');
  text = text.replace(/\b\d{2}:\d{2}:\d{2}(\.\d+)?\b/g, '<TS>');
  text = text.replace(/\b\d{13}\b/g, '<TS>');
  text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<ID>');
  text = text.replace(/\b[0-9a-f]{16,}\b/gi, '<ID>');
  text = text.replace(/(\/var\/folders\/|\/tmp\/|\/private\/var\/folders\/)[^\s'")]*/g, '<TMP>');
  // 位置情報は港(ポート)ルールより先に落とす(パス:行:列 と "line 12, column 5" の両方)。
  // 逆順だと 4〜5 桁の行番号(例 :1000:5)が先にポート表記として食われてしまい、
  // 3 桁の行番号(:999:5)とは別物になって指紋が壊れる(§15.2 の必須不変条件)。
  text = text.replace(/:\d+:\d+/g, '');
  text = text.replace(/\bline\s+\d+(\s*,\s*column\s+\d+)?/gi, 'line');
  text = text.replace(/:\d+\b/g, '');
  text = text.replace(/\bport\s*[:=]?\s*\d{2,5}\b/gi, 'port <PORT>');
  text = text.replace(/:\d{4,5}\b/g, ':<PORT>');
  text = text.replace(/\b\d+(\.\d+)?\s*(ms|s|seconds|sec)\b/gi, '<N>');
  text = text.replace(/\b\d+\s*tokens?\b/gi, '<N> tokens');
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

// 関数名と正規化したファイルパスだけ。行番号・列番号は含めない(§15.2)。
export function extractStackFrames(raw: string, limit = 3): string[] {
  const frames: string[] = [];
  for (const line of String(raw ?? '').split('\n')) {
    const match = line.match(/^\s*at\s+([^(\s]+)?\s*\(?([^)\s]+?)(?::\d+)?(?::\d+)?\)?\s*$/);
    if (!match) continue;
    const fn = (match[1] ?? '<anonymous>').trim();
    let path = (match[2] ?? '').trim();
    if (!path) continue;
    path = path.replace(/(\/var\/folders\/|\/tmp\/|\/private\/var\/folders\/)[^\s]*?\/(?=[^/]*$)/, '<TMP>/');
    path = path.replace(/^.*\/(?=(src|tests|lib|dist)\/)/, '');
    frames.push(`${fn}@${path}`);
    if (frames.length >= limit) break;
  }
  return frames;
}

export function computeFingerprint(input: {
  errorClass: string;
  commandId: string;
  message: string;
  stackFrames?: string[];
  failingTestId?: string | null;
  affectedRoute?: string | null;
}): string {
  const parts = [
    input.errorClass ?? '',
    input.commandId ?? '',
    normalizeMessage(input.message ?? ''),
    (input.stackFrames ?? []).join('|'),
    input.failingTestId ?? '',
    input.affectedRoute ?? ''
  ];
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}
