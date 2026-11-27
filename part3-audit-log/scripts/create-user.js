/**
 * Create a dashboard user. The API key is printed ONCE; only its hash is stored.
 *   npm run create-user -- --name "Ops viewer" --role viewer --stores 1,2
 *   npm run create-user -- --name "Second admin" --role admin
 */
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createAuth } from '../src/api/auth.js';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const config = loadConfig();
const db = openDatabase(config.databasePath);
const auth = createAuth(db);
const role = arg('role', 'viewer');
const storeIds = (arg('stores', '') || '').split(',').filter(Boolean).map(Number);
const { id, apiKey } = auth.createUser({ name: arg('name', 'Viewer'), role, storeIds });
console.log(`Created ${role} user #${id}${storeIds.length ? ` with access to stores ${storeIds.join(', ')}` : ''}`);
console.log(`API key (shown once): ${apiKey}`);
