import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Express, Response } from 'express';
import { LIVE_PROTOCOL, type LiveRevision, type LiveState } from '../src/live/protocol.js';
import type { CompiledWorld, CompilerMessage } from './live-compiler.js';
import { serveWorldSource } from './live-source.js';

const HISTORY = 8;
const MAX_BYTES = 64 * 1024 * 1024;

export function serveLiveWorld(app: Express, root: string) {
  const base = '/__r3/live';
  const directory = path.resolve(root, process.env.R3_WORLD_DIR ?? 'src/world');
  const clients = new Set<Response>();
  const builds = new Map<string, { revision: LiveRevision; files: CompiledWorld['files']; bytes: number }>();
  let bytes = 0;
  let error: string | null = null;
  let notice: string | null = null;
  let revision: LiveRevision | null = null;
  let compiler: ChildProcess;
  let restart: ReturnType<typeof setTimeout>;
  let stopped = false;

  const state = (): LiveState => ({ protocol: LIVE_PROTOCOL, revision, history: [...builds.keys()].reverse(), error, notice });
  function write(response: Response, data: string) {
    if (response.writableLength > 64 * 1024) response.destroy();
    else response.write(data);
  }
  function broadcast() {
    const event = `data: ${JSON.stringify(state())}\n\n`;
    for (const response of clients) write(response, event);
  }
  function failure(message: string) {
    error = message.slice(0, 4000);
    console.error(`[r3 live] ${error}`);
    broadcast();
  }

  function publish(output: CompiledWorld, buildMs: number) {
    const size = Object.values(output.files).reduce((sum, file) => sum + file.byteLength, 0);
    if (size > MAX_BYTES) return failure('The world build exceeds the artifact budget');
    const digest = createHash('sha256');
    for (const file of Object.keys(output.files).sort()) digest.update(file).update(output.files[file]);
    const id = digest.digest('hex').slice(0, 24);
    if (revision?.id === id && !error) return;
    const previous = builds.get(id);
    if (previous) { builds.delete(id); bytes -= previous.bytes; }
    revision = { id, entries: output.entries, buildMs };
    builds.set(id, { revision, files: output.files, bytes: size });
    bytes += size;
    for (const [old, build] of builds) {
      if (builds.size <= HISTORY && bytes <= MAX_BYTES) break;
      builds.delete(old);
      bytes -= build.bytes;
    }
    error = null;
    broadcast();
  }

  function start() {
    compiler = fork(path.join(root, 'server/live-compiler.ts'), [directory], {
      cwd: root, execArgv: ['--import', 'tsx'], serialization: 'advanced',
    });
    console.log(`[r3 live] compiler ${compiler.pid} watching ${directory}`);
    compiler.on('message', (message: CompilerMessage) => {
      if ('output' in message) publish(message.output, message.buildMs);
      else if ('error' in message) failure(message.error);
      else { notice = message.notice; broadcast(); }
    });
    compiler.on('error', err => failure(err.message));
    compiler.on('close', () => {
      if (stopped) return;
      failure('World compiler stopped. Restarting…');
      restart = setTimeout(start, 500);
    });
  }
  start();

  app.get(`${base}/events`, (_request, response) => {
    response.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    clients.add(response);
    write(response, `data: ${JSON.stringify(state())}\n\n`);
    response.on('close', () => clients.delete(response));
  });
  app.get(`${base}/revision/:id`, (request, response) => {
    const entry = builds.get(request.params.id);
    if (entry) response.set('Cache-Control', 'no-store').json(entry.revision);
    else response.sendStatus(404);
  });
  app.get<{ id: string; 0: string }>(`${base}/asset/:id/*`, (request, response) => {
    const name = request.params[0];
    const files = builds.get(request.params.id)?.files;
    const file = files && Object.hasOwn(files, name) ? files[name] : undefined;
    if (!file) return response.sendStatus(404);
    response.type(path.extname(name)).set('Cache-Control', 'private, max-age=31536000, immutable').send(file);
  });
  serveWorldSource(app, base, directory);
  const ping = setInterval(() => { for (const response of clients) write(response, ': keepalive\n\n'); }, 15_000);

  return () => {
    stopped = true;
    clearTimeout(restart);
    clearInterval(ping);
    compiler.kill();
    for (const response of clients) response.end();
  };
}
