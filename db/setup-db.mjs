// Creates (or re-applies the schema to) the memsim SQLite database.
// Uses Node's built-in SQLite, no npm install needed.
//   Run:  node db/setup-db.mjs
//
// Idempotent: safe to run repeatedly (CREATE TABLE IF NOT EXISTS).

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = join(here, 'memsim.db');
const schemaPath = join(here, 'schema.sql');

const schema = readFileSync(schemaPath, 'utf8');
const db = new DatabaseSync(dbPath);
db.exec(schema);

const version = db
  .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
  .get();

console.log(`memsim DB ready at: ${dbPath}`);
console.log(`schema_version: ${version.value}`);
db.close();
