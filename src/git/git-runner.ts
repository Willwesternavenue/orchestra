// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { OrchestratorError } from '../domain/errors.js';
import { parsePorcelain } from './git-status-parser.js';

const CANDIDATE_BINARIES = ['git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
let cachedBinary: string | null = null;

function probe(binary: string): boolean {
  try {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    return result.status === 0;
  } catch {
    return false;
  }
}

export function resolveGitBinary(config: any = {}): string {
  if (cachedBinary) return cachedBinary;
  const candidates = [process.env.ORCH_GIT_PATH, config?.git?.binary, ...CANDIDATE_BINARIES]
    .filter((value, index, list) => value && list.indexOf(value) === index);
  for (const candidate of candidates) {
    if (probe(candidate)) {
      cachedBinary = candidate;
      return candidate;
    }
  }
  throw new Error(
    `No working git binary found (tried: ${candidates.join(', ')}). ` +
    'Install git, agree to the Xcode license (sudo xcodebuild -license), or set ORCH_GIT_PATH.'
  );
}

export class GitRunner {
  binary: string;
  userName: string;
  userEmail: string;

  constructor(config: any = {}) {
    this.binary = resolveGitBinary(config);
    this.userName = config?.git?.user_name ?? 'Orchestrator Bot';
    this.userEmail = config?.git?.user_email ?? 'orchestrator@local.invalid';
  }

  run(cwd: string, args: string[], opts: any = {}): any {
    const result = spawnSync(this.binary, args, { cwd, encoding: 'utf8' });
    const outcome = {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      code: result.status ?? -1
    };
    if (outcome.code !== 0 && !opts.allowFailure) {
      throw new Error(`git ${args.join(' ')} failed (${outcome.code}): ${outcome.stderr.trim()}`);
    }
    return outcome;
  }

  version(): string {
    return this.run(process.cwd(), ['--version']).stdout.trim();
  }

  init(cwd: string): void {
    this.run(cwd, ['init', '-b', 'main']);
  }

  addAll(cwd: string): void {
    this.run(cwd, ['add', '-A']);
  }

  add(cwd: string, paths: string[]): void {
    // Use -A to handle all changes including deletions, renames, and additions
    // -A with pathspecs can fail on deleted files, so we use it without pathspecs
    // The caller (commitTask) has already validated all changes against scope
    this.run(cwd, ['add', '-A']);
  }

  commit(cwd: string, message: string): void {
    this.run(cwd, ['-c', `user.name=${this.userName}`, '-c', `user.email=${this.userEmail}`, 'commit', '-m', message]);
  }

  configUser(cwd: string): void {
    this.run(cwd, ['config', 'user.name', this.userName]);
    this.run(cwd, ['config', 'user.email', this.userEmail]);
  }

  treeSha(cwd: string): string {
    return this.run(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  }

  revParse(cwd: string, ref = 'HEAD'): string {
    return this.run(cwd, ['rev-parse', ref]).stdout.trim();
  }

  statusPorcelain(cwd: string): string[] {
    return this.run(cwd, ['status', '--porcelain']).stdout.split('\n').filter((line) => line.trim() !== '');
  }

  statusEntries(cwd: string): any[] {
    return parsePorcelain(this.run(cwd, ['status', '--porcelain']).stdout);
  }

  // Like statusEntries, but with --untracked-files=all so a newly created untracked
  // directory is expanded into its individual files instead of collapsing to a single
  // `?? dir/` entry. Model-authored code executed via run_command/verify_tests is not
  // filesystem-sandboxed and can create such a directory outside write_file's scope
  // check entirely; commitTask is the last boundary and must see every file inside it
  // before staging (matchesAny/isForbiddenPath against the collapsed `dir/` entry would
  // never look inside it). Used ONLY by checkpoint-service's commitTask — statusEntries
  // itself must keep the collapsed form because rollback-service's recursive untracked
  // cleanup (and its protectedPatterns semantics) relies on it.
  statusEntriesAll(cwd: string): any[] {
    return parsePorcelain(this.run(cwd, ['status', '--porcelain', '--untracked-files=all']).stdout);
  }

  assertCommitState(cwd: string, expectedBranch: string): void {
    const branch = this.run(cwd, ['branch', '--show-current']).stdout.trim();
    if (branch === '') throw new OrchestratorError('GIT_DIRTY', 'Repository is in detached HEAD state');
    if (branch !== expectedBranch) throw new OrchestratorError('GIT_WRONG_BRANCH', `Expected branch ${expectedBranch}, found ${branch}`);
    const gitDir = this.run(cwd, ['rev-parse', '--git-dir']).stdout.trim();
    const absGitDir = gitDir.startsWith('/') ? gitDir : `${cwd}/${gitDir}`;
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (existsSync(`${absGitDir}/${marker}`)) {
        throw new OrchestratorError('GIT_DIRTY', `Repository has an in-progress operation: ${marker}`);
      }
    }
  }

  diffHead(cwd: string): string {
    return this.run(cwd, ['diff', 'HEAD'], { allowFailure: true }).stdout;
  }

  resetHard(cwd: string, sha: string): void {
    this.run(cwd, ['reset', '--hard', sha]);
  }

  clean(cwd: string): void {
    this.run(cwd, ['clean', '-fd']);
  }

  tag(cwd: string, name: string): void {
    this.run(cwd, ['tag', name]);
  }

  checkoutNewBranch(cwd: string, name: string): void {
    this.run(cwd, ['checkout', '-b', name]);
  }

  logOneline(cwd: string): string {
    return this.run(cwd, ['log', '--oneline']).stdout.trim();
  }
}
