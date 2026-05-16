import fs from 'node:fs';
import path from 'node:path';

export interface RawTreeEntry {
  relPath: string;
  content: string;
}

export interface ManagedFileSpec {
  filePath: string;
  content: string;
  mode: 'always' | 'if-missing' | 'sentinel';
  sentinel?: string;
  executable?: boolean;
}

export interface MaterializeRawTreeOptions {
  target: string;
  entries: RawTreeEntry[];
  executableBasenames?: Set<string>;
}

function normalizeRelativePath(value: string): string {
  return value.split('/').join(path.sep);
}

export function collectRawTreeEntries(root: string): RawTreeEntry[] {
  const entries: RawTreeEntry[] = [];

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      entries.push({
        relPath: path.relative(root, abs).split(path.sep).join('/'),
        content: fs.readFileSync(abs, 'utf-8'),
      });
    }
  }

  if (!fs.existsSync(root)) return entries;
  walk(root);
  return entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export function globRawTreeEntries(prefix: string, rawEntries: Record<string, string>): RawTreeEntry[] {
  return Object.entries(rawEntries)
    .map(([modulePath, content]) => ({
      relPath: modulePath.slice(prefix.length),
      content,
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeManagedFile(spec: ManagedFileSpec): boolean {
  const { filePath, content, mode, sentinel, executable } = spec;
  const shouldWrite = (() => {
    if (mode === 'always') return true;
    if (!fs.existsSync(filePath)) return true;
    if (mode === 'if-missing') return false;
    try {
      return !fs.readFileSync(filePath, 'utf-8').includes(sentinel ?? '');
    } catch {
      return true;
    }
  })();

  if (!shouldWrite) return false;
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, 'utf-8');
  if (executable) fs.chmodSync(filePath, 0o755);
  return true;
}

export function removePathIfExists(target: string): boolean {
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

export function materializeRawTree(opts: MaterializeRawTreeOptions): void {
  const { target, entries, executableBasenames } = opts;
  removePathIfExists(target);
  ensureDir(target);
  for (const entry of entries) {
    const outPath = path.join(target, normalizeRelativePath(entry.relPath));
    ensureDir(path.dirname(outPath));
    fs.writeFileSync(outPath, entry.content, 'utf-8');
    if (executableBasenames?.has(path.basename(outPath))) fs.chmodSync(outPath, 0o755);
  }
}
