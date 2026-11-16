import { connect, type ClientHttp2Session } from 'node:http2';
import { importPKCS8, SignJWT, type JWTPayload } from 'jose';
import { z } from 'zod';
import type { Config } from './config.js';
import type { PushRegistration } from './store.js';
export interface Notification { title: 'Aide'; body: 'A task needs your attention'; hint?: string }
export interface PushProvider {
  send(registration: PushRegistration, notification: Notification): Promise<'sent' | 'invalid' | 'unavailable'>;
  close?(): void;
}
export const genericNotification = (hint?: string): Notification => ({ title: 'Aide', body: 'A task needs your attention', ...(hint ? { hint } : {}) });
export class PushGateway implements PushProvider {
  constructor(private readonly providers: Partial<Record<'apns' | 'fcm', PushProvider>>) {}
  async send(registration: PushRegistration, notification: Notification) {
    return this.providers[registration.provider]?.send(registration, notification) ?? 'unavailable';
  }
  close(): void { for (const provider of Object.values(this.providers)) provider.close?.(); }
}
export async function createPushGateway(config: Config): Promise<PushGateway> {
  const providers: Partial<Record<'apns' | 'fcm', PushProvider>> = {};
  if (config.APNS_KEY_P8) {
    let key: Awaited<ReturnType<typeof importPKCS8>>;
    try { key = await importPKCS8(config.APNS_KEY_P8.replace(/\\n/g, '\n'), 'ES256'); } catch { throw Error('Invalid APNS_KEY_P8'); }
    let cached = { jwt: '', until: 0 };
    let connection: ClientHttp2Session | undefined;
    function getConnection(): ClientHttp2Session {
      if (connection && !connection.closed && !connection.destroyed) return connection;
      const session = connect(`https://${config.APNS_PRODUCTION === 'true' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com'}`);
      connection = session;
      const clear = () => { if (connection === session) connection = undefined; };
      session.on('error', clear); session.on('close', clear);
      session.on('goaway', () => { clear(); session.close(); });
      return session;
    }
    providers.apns = { async send(registration, notification) {
      if (registration.environment !== (config.APNS_PRODUCTION === 'true' ? 'production' : 'sandbox')) return 'unavailable';
      if (Date.now() >= cached.until) cached = { jwt: await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: config.APNS_KEY_ID }).setIssuer(config.APNS_TEAM_ID!).setIssuedAt().sign(key), until: Date.now() + 50 * 60_000 };
      return new Promise((resolve) => {
        const session = getConnection();
        let settled = false;
        const finish = (result: 'sent' | 'invalid' | 'unavailable') => { if (settled) return; settled = true; clearTimeout(timer); session.off('error', failed); request.close(); resolve(result); };
        const failed = () => finish('unavailable');
        const timer = setTimeout(() => finish('unavailable'), 10_000);
        session.once('error', failed);
        const request = session.request({ ':method': 'POST', ':path': `/3/device/${encodeURIComponent(registration.token)}`, authorization: `bearer ${cached.jwt}`, 'apns-topic': config.APNS_TOPIC!, 'apns-push-type': 'alert', 'apns-priority': '10' });
        let status = 0, body = '';
        request.on('response', headers => { status = Number(headers[':status']); });
        request.on('data', chunk => { if (body.length < 8192) body += chunk.toString(); });
        request.on('error', () => finish('unavailable'));
        request.on('end', () => {
          let reason = ''; try { reason = JSON.parse(body).reason; } catch { /* no provider diagnostics in logs */ }
          finish(status === 200 ? 'sent' : status === 410 || ['BadDeviceToken','DeviceTokenNotForTopic','Unregistered'].includes(reason) ? 'invalid' : 'unavailable');
        });
        request.end(JSON.stringify({ aps: { alert: { title: notification.title, body: notification.body }, sound: 'default' }, ...(notification.hint ? { hint: notification.hint } : {}) }));
      });
    }, close() { connection?.destroy(); connection = undefined; } };
  }
  if (config.FCM_SERVICE_ACCOUNT_JSON) {
    let account: { project_id: string; client_email: string; private_key: string };
    try { account = z.object({ project_id: z.string().regex(/^[a-z0-9-]+$/), client_email: z.string().email(), private_key: z.string().min(1) }).parse(JSON.parse(config.FCM_SERVICE_ACCOUNT_JSON)); }
    catch { throw Error('Invalid FCM_SERVICE_ACCOUNT_JSON'); }
    let key: Awaited<ReturnType<typeof importPKCS8>>;
    try { key = await importPKCS8(account.private_key, 'RS256'); } catch { throw Error('Invalid FCM private key'); }
    let cached = { token: '', until: 0 };
    providers.fcm = { async send(registration, notification) {
      if (Date.now() >= cached.until) {
        const claims: JWTPayload = { scope: 'https://www.googleapis.com/auth/firebase.messaging' };
        const assertion = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setIssuer(account.client_email).setSubject(account.client_email).setAudience('https://oauth2.googleapis.com/token').setIssuedAt().setExpirationTime('1h').sign(key);
        const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(10_000) });
        if (!response.ok) return 'unavailable';
        const result = z.object({ access_token: z.string(), expires_in: z.number() }).parse(await response.json());
        cached = { token: result.access_token, until: Date.now() + Math.max(0, result.expires_in - 60) * 1000 };
      }
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST', headers: { authorization: `Bearer ${cached.token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ message: { token: registration.token, notification: { title: notification.title, body: notification.body }, ...(notification.hint ? { data: { hint: notification.hint } } : {}) } }) });
      if (response.ok) return 'sent';
      const body = await response.json() as { error?: { details?: { '@type'?: string; errorCode?: string }[] } };
      const invalid = body.error?.details?.some(d => d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' && ['UNREGISTERED','INVALID_ARGUMENT'].includes(d.errorCode ?? ''));
      return invalid ? 'invalid' : 'unavailable';
    } };
  }
  return new PushGateway(providers);
}
