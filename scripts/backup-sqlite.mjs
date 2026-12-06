#!/usr/bin/env node
// Online, consistent backup of every SQLite file under --data (default ./data, where docker-compose.yml
// bind-mounts each service's /data). Usage: node scripts/backup-sqlite.mjs [--data DIR] [--out DIR]
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// better-sqlite3 is a dependency of the kernel package, not of the workspace root (pnpm keeps them apart).
const Database = createRequire(join(root, "packages/durable-kernel/package.json"))("better-sqlite3");

const { values } = parseArgs({ options: { data: { type: "string" }, out: { type: "string" } } });
const dataDir = resolve(values.data ?? join(root, "data"));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = resolve(values.out ?? join(root, "backups", stamp));

if (!existsSync(dataDir) || !lstatSync(dataDir).isDirectory()) {
  console.error(`Data directory does not exist: ${dataDir}`);
  process.exit(1);
}

/** Sandbox copy-outs (older layouts kept them under /data); their content is untrusted and not ours to back up. */
const SKIP_DIRS = new Set(["sandbox-scratch", "ll-sandbox"]);

/**
 * Regular *.sqlite files only; symlinks (files or directories) are skipped, never followed. An unreadable
 * entry is reported and skipped instead of aborting the whole backup.
 */
function walkSqlite(dir) {
  const files = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    console.error(`skipped unreadable directory ${relative(dataDir, dir) || "."}: ${e.code ?? e.message}`);
    return files;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || (st.isDirectory() && SKIP_DIRS.has(entry))) continue;
    if (st.isDirectory()) files.push(...walkSqlite(full));
    else if (st.isFile() && entry.endsWith(".sqlite")) files.push(full);
  }
  return files;
}

const files = walkSqlite(dataDir);
if (files.length === 0) {
  console.error(`No SQLite databases found under ${dataDir}`);
  process.exit(2);
}
mkdirSync(outDir, { recursive: true, mode: 0o700 });
chmodSync(outDir, 0o700);

let failed = 0;
for (const srcPath of files) {
  const rel = relative(dataDir, srcPath);
  const dstPath = join(outDir, rel);
  mkdirSync(dirname(dstPath), { recursive: true, mode: 0o700 });
  let db;
  try {
    // Not readonly: a WAL database needs its -shm; the backup API only reads pages. busy timeout for live writers.
    db = new Database(srcPath, { fileMustExist: true, timeout: 10_000 });
    await db.backup(dstPath);
    chmodSync(dstPath, 0o600);
    console.log(`backed up ${rel}`);
  } catch (e) {
    failed++;
    console.error(`FAILED ${rel}: ${e.message}`);
  } finally {
    db?.close();
  }
}
console.log(`Done: ${files.length - failed}/${files.length} SQLite database(s) backed up to ${outDir}`);
process.exit(failed ? 3 : 0);
