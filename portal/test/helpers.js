import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// The schema lives with the Python builder (templates/warehouse/schema.sql); the portal only reads it in tests.
const SCHEMA = new URL('../../templates/warehouse/schema.sql', import.meta.url);
const FIXTURE = new URL('./fixtures/walrus-fixture.sql', import.meta.url);

export const fixtureSql = () => `${readFileSync(SCHEMA, 'utf8')}\n${readFileSync(FIXTURE, 'utf8')}`;

// An in-memory walrus.db with 3 weeks and 6 made-up people. Page tests pass it as `db`.
export function fixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(fixtureSql());
  return db;
}

// The same fixture written to a file, for code that opens walrus.db from disk.
export function writeFixtureFile(path, { userVersion } = {}) {
  const db = new DatabaseSync(path);
  db.exec(fixtureSql());
  if (userVersion !== undefined) db.exec(`PRAGMA user_version = ${Number(userVersion)}`);
  db.close();
}
