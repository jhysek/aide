import { readConfig } from './config.js';
import { createLogger, createRelayServer } from './index.js';
import { createPushGateway } from './push.js';
async function main() {
  process.umask(0o077);
  const config = readConfig(); const logger = createLogger(config.LOG_LEVEL);
  const relay = await createRelayServer({ databasePath: config.DATABASE_PATH, publicOrigin: config.PUBLIC_ORIGIN,
    trustProxy: config.TRUST_PROXY === 'true', logger, push: await createPushGateway(config) });
  await relay.listen(config.PORT, '0.0.0.0'); logger.info({ event: 'listening', port: config.PORT });
  const shutdown = () => { void relay.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
}
void main().catch(() => { process.stderr.write('Relay startup failed; verify configuration and database permissions.\n'); process.exitCode = 1; });
