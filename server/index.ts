// r3 server: host filesystem browser + one radare2 process per websocket.
import express from 'express';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { listDir } from './fsbrowse.js';
import { Session } from './session.js';
import { synthesize, TTS_MAX } from './tts.js';
import { serveLiveWorld } from './live-world.js';
import { liveCertificate } from './tls.js';

// R3_LAN=1 opens r3 to the network (a headset on Wi-Fi); an explicit R3_HOST still wins
const HOST = process.env.R3_HOST ?? (process.env.R3_LAN ? '0.0.0.0' : '127.0.0.1');
const live = process.env.R3_LIVE === '1';
const secure = live && !!process.env.R3_LAN;
const PORT = Number(process.env.R3_PORT ?? (live ? 5173 : 3133));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const app = express();

app.get('/api/r2', (_req, res) => {
  execFile('r2', ['-v'], { timeout: 5000 }, (err, stdout) => {
    if (err) return res.json({ ok: false, error: 'radare2 (r2) not found in PATH' });
    res.json({ ok: true, version: stdout.split('\n')[0].trim(), home: os.homedir() });
  });
});

app.get('/api/ls', async (req, res) => {
  try {
    res.json(await listDir(typeof req.query.path === 'string' ? req.query.path : undefined));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

// Clippy's voice for browsers without speech synthesis (the Quest browser): { text } in, a WAV out (server/tts.ts)
app.post('/api/tts', express.json({ limit: '32kb' }), async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : '';
  if (!text.trim() || text.length > TTS_MAX) return res.status(400).json({ error: `text must be 1 to ${TTS_MAX} characters` });
  try {
    res.type('audio/wav').set('Cache-Control', 'no-store').send(Buffer.from(await synthesize(text)));
  } catch (e) {
    res.status(422).json({ error: (e as Error).message });
  }
});

const stopLive = live ? serveLiveWorld(app, root) : undefined;
const dist = path.resolve(root, live ? process.env.R3_LIVE_SHELL ?? 'node_modules/.r3-live-shell' : 'dist');
if ((live || process.env.NODE_ENV === 'production') && existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

const server = secure ? createHttpsServer(liveCertificate(root), app) : createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20 });
const sessions = new Set<Session>();
wss.on('connection', ws => {
  const session = new Session(ws);
  sessions.add(session);
  ws.once('close', () => sessions.delete(session));
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = address && typeof address !== 'string' ? address.port : PORT;
  console.log(`\x1b[35m[r3]\x1b[0m listening on ${secure ? 'https' : 'http'}://${HOST}:${port}`);
  if (secure) console.warn('[r3] R3_LAN exposes the analysis API and host file browser to the network.');
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stopLive?.();
    for (const session of sessions) session.close();
    for (const c of wss.clients) c.terminate();
    process.exit(0);
  });
}
