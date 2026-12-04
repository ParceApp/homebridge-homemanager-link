/**
 * Manually pairs this plugin with Homemanager Cloud, the same way the app does:
 * logs in to Homebridge Config UI X and sends /claim to the plugin UI server over its websocket.
 *
 * Usage:
 *   npm run pair -- --username admin --password secret --token <registrationToken> [--url http://localhost:8581] [--otp 123456]
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { io } from 'socket.io-client';

const PLUGIN_NAME: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
const TIMEOUT_MS = 30_000;

const { values: args } = parseArgs({
  options: {
    username: { type: 'string', short: 'u' },
    password: { type: 'string', short: 'p' },
    token: { type: 'string', short: 't' },
    url: { type: 'string', default: 'http://localhost:8581' },
    otp: { type: 'string' },
  },
});

if (!args.username || !args.password || !args.token) {
  console.error('Usage: npm run pair -- --username <user> --password <pass> --token <registrationToken> [--url http://localhost:8581] [--otp <code>]');
  process.exit(1);
}

const { username, password, token } = args;
const baseUrl = args.url!.replace(/\/+$/, '');

async function login(): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, otp: args.otp }),
  });
  if (!res.ok) {
    throw new Error(`Login failed (HTTP ${res.status}): ${await res.text()}`);
  }
  return ((await res.json()) as { access_token: string }).access_token;
}

function claim(accessToken: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = io(`${baseUrl}/plugins/settings-ui`, { auth: { token: accessToken }, transports: ['websocket'] });
    const requestId = randomUUID();
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const done = <T>(fn: (value: T) => void, value: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer ?? undefined);
      socket.disconnect();
      fn(value);
    };
    timer = setTimeout(() => done(reject, new Error('Timed out waiting for the plugin UI server')), TIMEOUT_MS);

    socket.on('connect', () => socket.emit('start', PLUGIN_NAME));
    socket.on('connect_error', (err) => done(reject, new Error(`Websocket connection failed: ${err.message}`)));
    // Config UI X drops the socket when the session is invalid or the user is not an admin.
    socket.on('disconnect', (reason) => done(reject, new Error(`Disconnected by Homebridge UI (${reason}); the user must be an admin`)));
    socket.on('ready', (payload?: { server?: boolean }) => {
      if (payload?.server === false) {
        return done(reject, new Error(`${PLUGIN_NAME} has no plugin UI server (is it installed in this Homebridge?)`));
      }
      console.log(`Started websocket to ${PLUGIN_NAME} plugin UI server. Sending claim request...`);
      // Config UI X forwards this payload to the plugin UI server as-is, which only handles action 'request'.
      socket.emit('request', { action: 'request', requestId, path: '/claim', body: { registrationToken: token } });
    });
    socket.on('server_error', (payload) => done(reject, new Error(`Plugin UI server error: ${JSON.stringify(payload)}`)));
    socket.on('response', (payload: { requestId?: string; success?: boolean; data?: { message?: string; error?: { code?: string } } }) => {
      if (payload?.requestId !== requestId) {
        return;
      }
      if (payload.success) {
        done(resolve, payload.data);
      } else {
        const code = payload.data?.error?.code;
        done(reject, new Error(`${code ? `[${code}] ` : ''}${payload.data?.message ?? 'Claim failed'}`));
      }
    });
  });
}

try {
  console.log(`Logging in to ${baseUrl} as ${username}...`);
  const accessToken = await login();

  console.log('Starting claiming process...');
  const status = await claim(accessToken);
  console.log('Paired successfully:');

  console.log(JSON.stringify(status, null, 2));
} catch (err) {
  console.error(`Pairing failed: ${(err as Error).message}`);
  process.exit(1);
}
