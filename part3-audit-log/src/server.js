import { loadConfig } from './config.js';
import { createLogger } from './lib/logger.js';
import { openDatabase } from './db.js';
import { createApp } from './app.js';
import { runRetention } from './retention.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
if (config.problems.length) {
  logger.error('config.invalid', { problems: config.problems });
  process.exit(1);
}

const db = openDatabase(config.databasePath);
const { app, queue } = createApp({ db, config, logger });
queue.start(config.worker.pollMs);
runRetention(db, config.retention, logger);
setInterval(() => runRetention(db, config.retention, logger), 6 * 60 * 60 * 1000).unref();

const server = app.listen(config.port, () =>
  logger.info('server.started', { port: config.port, dashboard: `http://localhost:${config.port}/`, enrichment: config.enableEventsEnrichment }),
);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    queue.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
