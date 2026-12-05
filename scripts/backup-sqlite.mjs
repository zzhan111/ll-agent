#!/usr/bin/env node
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = argVal("--data") ?? join(root, "data");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = argVal("--out") ?? join(root, "backups", stamp);

if (!existsSync(dataDir)) {
  console.error(`Data directory does not exist: ${dataDir}`);
  process.exit(1);
}

function walkSqlite(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) files.push(...walkSqlite(full));
    else if (entry.endsWith(".sqlite")) files.push(full);
  }
  return files;
}

const files = walkSqlite(dataDir);
mkdirSync(outDir, { recursive: true });

for (const srcPath of files) {
  const rel = relative(dataDir, srcPath);
  const dstPath = join(outDir, rel);
  mkdirSync(dirname(dstPath), { recursive: true });
  const db = new Database(srcPath, { readonly: true });
  try {
    await db.backup(dstPath);
    console.log(`backed up ${rel} -> ${dstPath}`);
  } finally {
    db.close();
  }
}
console.log(`Done: ${files.length} SQLite database(s) backed up to ${outDir}`);
