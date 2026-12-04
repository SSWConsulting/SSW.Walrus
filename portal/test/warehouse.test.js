import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createWarehouse, openWarehouseFile } from '../src/warehouse.js';
import { fixtureDb, writeFixtureFile } from './helpers.js';

const quiet = { warn() {}, error() {} };

// A fake `data` container holding walrus.db as a local source file with an ETag.
function fakeData(state) {
  const calls = { properties: 0, downloads: 0 };
  return {
    calls,
    getBlobClient(name) {
      assert.equal(name, 'walrus.db');
      return {
        async getProperties() {
          calls.properties += 1;
          if (!state.source) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return { etag: state.etag };
        },
        async downloadToFile(path) {
          calls.downloads += 1;
          copyFileSync(state.source, path);
        },
      };
    },
  };
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'walrus-wh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('fixture loads and has 3 weeks', () => {
  const db = fixtureDb();
  assert.equal(db.prepare('SELECT count(*) AS n FROM weeks').get().n, 3);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
});

test('warehouse returns null when blob missing', async (t) => {
  const dir = scratch(t);
  const wh = createWarehouse({ container: fakeData({}), localPath: join(dir, 'walrus.db'), logger: quiet });
  assert.equal(await wh.get(), null);
});

test('warehouse downloads once then reuses until refreshMs', async (t) => {
  const dir = scratch(t);
  const source = join(dir, 'source.db');
  writeFixtureFile(source);
  const data = fakeData({ source, etag: '"1"' });
  let clock = 0;
  const wh = createWarehouse({ container: data, localPath: join(dir, 'walrus.db'), refreshMs: 60000, now: () => clock, logger: quiet });
  const first = await wh.get();
  assert.equal(first.prepare('SELECT count(*) AS n FROM weeks').get().n, 3);
  clock = 30000;
  assert.equal(await wh.get(), first);
  assert.equal(data.calls.properties, 1);
  clock = 61000;
  assert.equal(await wh.get(), first, 'same ETag keeps the open database');
  assert.equal(data.calls.properties, 2);
  assert.equal(data.calls.downloads, 1);
});

test('concurrent gets share one refresh', async (t) => {
  const dir = scratch(t);
  const source = join(dir, 'source.db');
  writeFixtureFile(source);
  const data = fakeData({ source, etag: '"1"' });
  const wh = createWarehouse({ container: data, localPath: join(dir, 'walrus.db'), logger: quiet });
  const [a, b] = await Promise.all([wh.get(), wh.get()]);
  assert.equal(a, b);
  assert.equal(data.calls.downloads, 1);
});

test('warehouse swaps in a new file when the ETag changes', async (t) => {
  const dir = scratch(t);
  const source = join(dir, 'source.db');
  writeFixtureFile(source);
  const state = { source, etag: '"1"' };
  let clock = 0;
  const wh = createWarehouse({ container: fakeData(state), localPath: join(dir, 'walrus.db'), now: () => clock, logger: quiet });
  await wh.get();
  const next = join(dir, 'next.db');
  writeFixtureFile(next);
  const extra = new DatabaseSync(next);
  extra.exec("INSERT INTO weeks (week_id, survey_date, topic, response_count) VALUES ('2026-12-04-ctf-new', '2026-12-04', 'New', 1)");
  extra.close();
  Object.assign(state, { source: next, etag: '"2"' });
  clock = 61000;
  const swapped = await wh.get();
  assert.equal(swapped.prepare('SELECT count(*) AS n FROM weeks').get().n, 4);
});

test('warehouse returns null for wrong user_version', async (t) => {
  const dir = scratch(t);
  const source = join(dir, 'source.db');
  writeFixtureFile(source, { userVersion: 99 });
  const wh = createWarehouse({ container: fakeData({ source, etag: '"1"' }), localPath: join(dir, 'walrus.db'), logger: quiet });
  assert.equal(await wh.get(), null);
  assert.throws(() => openWarehouseFile(source), /schema version 99/);
});

test('warehouse keeps the last good file when a refresh fails', async (t) => {
  const dir = scratch(t);
  const source = join(dir, 'source.db');
  writeFixtureFile(source);
  const state = { source, etag: '"1"' };
  let clock = 0;
  const wh = createWarehouse({ container: fakeData(state), localPath: join(dir, 'walrus.db'), now: () => clock, logger: quiet });
  const good = await wh.get();
  const bad = join(dir, 'bad.db');
  writeFixtureFile(bad, { userVersion: 99 });
  Object.assign(state, { source: bad, etag: '"2"' });
  clock = 61000;
  assert.equal(await wh.get(), good);
});
