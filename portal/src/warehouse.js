import { rename, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

// The walrus.db layout this portal understands (templates/warehouse/schema.sql sets it).
export const SCHEMA_VERSION = 1;
export const DB_BLOB = 'walrus.db';

// Open a walrus.db read-only, refusing a file built for a different schema.
export function openWarehouseFile(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`walrus.db schema version ${version}, expected ${SCHEMA_VERSION}`);
  }
  return db;
}

// Keeps a local copy of data/walrus.db. The weekly job rebuilds the file and uploads it; get()
// checks the blob's ETag at most once per refreshMs and swaps in a new copy when it changed.
// get() resolves to null when there is no usable database yet, and keeps the last good copy when
// a refresh fails, so the cross-survey pages degrade and the dashboards never depend on it.
export function createWarehouse({ container, localPath, refreshMs = 60000, now = Date.now, logger = console }) {
  let db = null;
  let etag = null;
  let checkedAt = -Infinity;
  let inflight = null;

  function close() {
    if (db) db.close();
    db = null;
    etag = null;
  }

  async function refresh() {
    const blob = container.getBlobClient(DB_BLOB);
    let props;
    try {
      props = await blob.getProperties();
    } catch (error) {
      if (error.statusCode === 404) return close();
      throw error;
    }
    if (db && props.etag === etag) return;
    const tmp = `${localPath}.tmp`;
    try {
      await blob.downloadToFile(tmp);
      openWarehouseFile(tmp).close();
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    close();
    await rename(tmp, localPath);
    db = openWarehouseFile(localPath);
    etag = props.etag;
  }

  return {
    async get() {
      if (now() - checkedAt >= refreshMs) {
        inflight ||= refresh()
          .catch((error) => logger.warn('walrus.db refresh failed', { message: error.message }))
          .finally(() => { checkedAt = now(); inflight = null; });
        await inflight;
      }
      return db;
    },
  };
}
