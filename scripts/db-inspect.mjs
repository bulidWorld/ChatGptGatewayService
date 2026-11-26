#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { join } from 'node:path';

const path = process.argv[2] ?? join(process.cwd(), 'data', 'gateway.sqlite');
const db = new DatabaseSync(path, { readOnly: true });
try {
  console.log(JSON.stringify({ database: path, bytes: statSync(path).size }, null, 2));
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    const count = db.prepare(`SELECT COUNT(*) AS rows FROM "${name.replaceAll('"', '""')}"`).get();
    console.log(`table ${name}: ${count.rows} rows`);
  }
  try {
    for (const row of db.prepare('SELECT name, SUM(pgsize) AS bytes, SUM(ncell) AS cells FROM dbstat GROUP BY name ORDER BY bytes DESC').all()) {
      console.log(`storage ${row.name}: ${row.bytes} bytes, ${row.cells} cells`);
    }
  } catch (error) {
    console.log(`dbstat unavailable: ${error.message}`);
  }
} finally {
  db.close();
}
