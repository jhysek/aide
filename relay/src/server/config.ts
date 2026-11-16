import { z } from 'zod';
const Config = z.object({ PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATABASE_PATH: z.string().min(1).default('/data/relay.sqlite'), PUBLIC_ORIGIN: z.string().url(),
  LOG_LEVEL: z.enum(['fatal','error','warn','info','debug','trace','silent']).default('info'),
  TRUST_PROXY: z.enum(['true','false']).default('false'),
  APNS_KEY_P8: z.string().optional(), APNS_KEY_ID: z.string().optional(), APNS_TEAM_ID: z.string().optional(), APNS_TOPIC: z.string().optional(),
  APNS_PRODUCTION: z.enum(['true','false']).default('true'), FCM_SERVICE_ACCOUNT_JSON: z.string().optional() });
export function readConfig(env: Record<string, string | undefined> = process.env) {
  const parsed = Config.safeParse(env);
  // Never include input values (private keys/service account JSON) in diagnostics.
  if (!parsed.success) throw Error(`Invalid configuration fields: ${parsed.error.issues.map(i => i.path.join('.')).join(', ')}`);
  const config = parsed.data;
  const origin = new URL(config.PUBLIC_ORIGIN);
  if (origin.username || origin.password || origin.origin !== config.PUBLIC_ORIGIN ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(origin.hostname)))) throw Error('PUBLIC_ORIGIN must be an HTTPS origin (HTTP allowed on loopback only)');
  const apns = [config.APNS_KEY_P8, config.APNS_KEY_ID, config.APNS_TEAM_ID, config.APNS_TOPIC];
  if (apns.some(Boolean) && !apns.every(Boolean)) throw Error('APNs configuration is incomplete');
  return config;
}
export type Config = ReturnType<typeof readConfig>;
