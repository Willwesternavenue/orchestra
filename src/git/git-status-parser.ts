export type StatusEntry = { x: string; y: string; path: string; origPath: string | null };

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  let result = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\') {
      result += ch;
      continue;
    }
    const next = inner[i + 1];
    i += 1;
    if (next === 'n') result += '\n';
    else if (next === 't') result += '\t';
    else if (next === '"') result += '"';
    else if (next === '\\') result += '\\';
    else if (next >= '0' && next <= '7') {
      const octal = inner.slice(i, i + 3);
      result += String.fromCharCode(parseInt(octal, 8));
      i += 2;
    } else result += next;
  }
  return result;
}

function splitRename(body: string): { origPath: string | null; path: string } {
  // クォートを考慮して " -> " で分割する
  if (body.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < body.length; i += 1) {
      if (body[i] === '"' && body[i - 1] !== '\\') { end = i; break; }
    }
    if (end !== -1 && body.slice(end + 1, end + 5) === ' -> ') {
      return { origPath: unquoteGitPath(body.slice(0, end + 1)), path: unquoteGitPath(body.slice(end + 5)) };
    }
    return { origPath: null, path: unquoteGitPath(body) };
  }
  const arrow = body.indexOf(' -> ');
  if (arrow === -1) return { origPath: null, path: unquoteGitPath(body) };
  return { origPath: unquoteGitPath(body.slice(0, arrow)), path: unquoteGitPath(body.slice(arrow + 4)) };
}

export function parsePorcelain(text: string): StatusEntry[] {
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => {
    const x = line[0];
    const y = line[1];
    const { origPath, path } = splitRename(line.slice(3));
    return { x, y, path, origPath };
  });
}
