import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_PATHS = 2048;
const MAX_DIRTY_BYTES = 32 * 1024 * 1024;

async function git(cwd, args) {
  const result = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout: 4000, maxBuffer: 2 * 1024 * 1024, windowsHide: true
  });
  return result.stdout;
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
