import { createServer } from 'node:http';
import { loadConfig } from './config.js';
import { createAuth } from './auth.js';
import { createData, createReports } from './storage.js';
import { createWarehouse } from './warehouse.js';
import { createHandler } from './app.js';

const config = loadConfig();
// Discover IdentityServer on first sign-in, so a short IdentityServer outage at startup
// does not stop signed-in people from reading dashboards.
let pending;
const getAuth = () => (pending ||= createAuth(config).catch((error) => { pending = undefined; throw error; }));
const auth = {
  begin: async () => (await getAuth()).begin(),
  finish: async (...args) => (await getAuth()).finish(...args),
  // Signing out locally must still work when IdentityServer cannot be reached.
  logoutUrl: async (idToken) => {
    try { return (await getAuth()).logoutUrl(idToken); } catch { return `${config.origin}/auth/signed-out`; }
  },
};

const warehouse = createWarehouse({ container: createData(config), localPath: config.warehousePath });
const server = createServer(createHandler({ config, auth, reports: createReports(config), warehouse }));
server.requestTimeout = 120000;
server.headersTimeout = 15000;
server.listen(config.port, () => console.log(`Walrus portal listening on ${config.port}`));
process.on('SIGTERM', () => server.close());
