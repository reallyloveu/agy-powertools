import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_PATHS = 2048;
const MAX_DIRTY_BYTES = 32 * 1024 * 1024;

async function git(cwd, args, timeout = 4000) {
  const result = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true
  });
  return result.stdout;
}

export async function createWorkerWorktree(cwd, sessionId, baseCommit) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/.test(sessionId)) throw new Error('Invalid worktree session ID.');
  const source = await realpath(cwd);
  const root = await realpath((await git(source, ['rev-parse', '--show-toplevel'])).trimEnd());
  if (baseCommit != null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) throw new Error('baseCommit must be a full commit SHA.');
  if (!baseCommit && (await git(root, ['status', '--porcelain', '--untracked-files=normal'])).trim()) {
    throw new Error('The source has uncommitted changes. Supply a common baseCommit to use committed files only, or use the original workspace.');
  }
  const commit = (await git(root, ['rev-parse', '--verify', (baseCommit || 'HEAD') + '^{commit}'])).trim();
  const subdir = relative(root, source);
  if (subdir && (await git(root, ['cat-file', '-t', commit + ':' + subdir.split(sep).join('/')])).trim() !== 'tree')
    throw new Error('The workspace subdirectory is not a directory at the selected commit.');
  // Keep user code alongside the repository. Uninstalling the plugin can purge its own data directory.
  const [mainEntry] = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
  if (!mainEntry.startsWith('worktree ')) throw new Error('Git did not identify the main worktree.');
  const main = await realpath(mainEntry.slice('worktree '.length));
  if (dirname(main) === main) throw new Error('A repository at a volume root requires a manually prepared worktree.');
  const parent = join(dirname(main), basename(main) + '.agy-worktrees');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error('The worktree storage directory is a symbolic link.');
  const worktree = join(parent, sessionId);
  await mkdir(worktree, { mode: 0o700 });
  const hooks = process.platform === 'win32' ? 'NUL' : '/dev/null';
  try {
    await git(root, ['-c', 'core.hooksPath=' + hooks, 'worktree', 'add', '--detach', worktree, commit], 120000);
  } catch (err) {
    await rmdir(worktree).catch(() => {}); // Only the empty directory reserved above may be removed.
    throw new Error('Could not create worktree at ' + worktree + '. ' + err.message, { cause: err });
  }
  return { root: worktree, source: root, baseCommit: commit, cwd: join(worktree, subdir) };
}

async function fingerprintFile(path, stat) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return null;
    const size = Number(opened.size);
    const chunk = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
    const hash = createHash('sha256');
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (!bytesRead) return null;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const final = await file.stat({ bigint: true });
    return final.size === opened.size && final.ctimeNs === opened.ctimeNs ? hash.digest('hex') : null;
  } finally {
    await file.close();
  }
}

// Compare the index and worktree without staging files or writing Git objects.
// Fingerprints stay in memory. Never infer authorship from a workspace change.
export async function captureGitWorkspace(cwd) {
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
    const output = await git(cwd, ['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
      '--no-renames', '--untracked-files=all', '--ignore-submodules=all', '--', '.']);
    const files = new Map();
    let head = '';
    let bytes = 0;
    for (const record of output.split('\0')) {
      if (record.startsWith('# branch.oid ')) head = record.slice(13);
      if (!record || record.startsWith('# ')) continue;
      const match = /^(1 (?:\S+ ){7}|u (?:\S+ ){9}|\? )([\s\S]+)$/.exec(record);
      if (!match || match[2].includes('\uFFFD') || files.size >= MAX_PATHS) return null;
      const fullPath = resolve(root, match[2]);
      const path = relative(cwd, fullPath);
      if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return null;
      let content = 'missing';
      try {
        const stat = await lstat(fullPath, { bigint: true });
        if (stat.isSymbolicLink()) {
          content = 'link:' + await readlink(fullPath);
        } else if (stat.isFile()) {
          bytes += Number(stat.size);
          if (bytes > MAX_DIRTY_BYTES) return null;
          content = await fingerprintFile(fullPath, stat);
          if (content === null) return null;
        } else {
          return null;
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      files.set(path.split(sep).join('/'), match[1] + content);
    }
    return head ? { root, head, files } : null;
  } catch {
    return null;
  }
}

export async function compareGitWorkspace(cwd, before) {
  const after = before && await captureGitWorkspace(cwd);
  if (!after || before.root !== after.root || before.head !== after.head) return { status: 'unavailable' };
  const paths = new Set([...before.files.keys(), ...after.files.keys()]);
  const files = [];
  for (const path of [...paths].sort()) {
    if (before.files.get(path) !== after.files.get(path)) {
      files.push({ path, previouslyDirty: before.files.has(path) });
    }
  }
  return { status: 'compared', files };
}
