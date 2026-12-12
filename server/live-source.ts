import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';

const MAX_SOURCE = 128 * 1024;

function version(contents: string) { return createHash('sha256').update(contents).digest('hex'); }

function equal(a: unknown, b: string) {
  if (typeof a !== 'string') return false;
  const bytes = Buffer.from(a);
  const expected = Buffer.from(b);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

function isSource(name: string) {
  return /\.(?:ts|glsl|json)$/.test(name) && name.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(part));
}

function files(directory: string) {
  // readdir's recursive scan doesn't enter symlinked directories.
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .filter(isSource).sort();
}

function sourcePath(directory: string, name: unknown) {
  if (typeof name !== 'string' || name.length > 200 || !isSource(name)) throw new Error('Choose a file inside the world source directory');
  const file = path.join(directory, name);
  if (realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('World source paths must stay inside the source directory');
  return file;
}

function read(file: string) {
  let info;
  try { info = lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.size > MAX_SOURCE) throw new Error('Source must be a regular file under 128 KiB');
  const text = readFileSync(file, 'utf8');
  return { text, version: version(text) };
}

export function serveWorldSource(app: Express, base: string, directory: string) {
  const token = randomBytes(32).toString('hex');
  const code = String(randomInt(100_000, 1_000_000));
  const attempts: number[] = [];
  if (process.env.R3_LAN) console.log(`[r3 live] WristOS source pairing code ${code}`);

  const local = (request: Request) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
    && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(request.get('host') ?? '');
  const origin = (request: Request) => request.get('origin') === `${request.protocol}://${request.get('host')}`;
  const paired = (request: Request, response: Response, next: () => void) => {
    response.set('Cache-Control', 'no-store');
    if (!equal(request.get('authorization'), `Bearer ${token}`)) { response.sendStatus(401); return; }
    next();
  };
  const json = express.json({ limit: '1mb' });

  app.post(`${base}/pair`, json, (request, response) => {
    response.set('Cache-Control', 'no-store');
    if (!origin(request) || (!local(request) && !request.secure)) return response.sendStatus(403);
    if (!local(request)) {
      const now = Date.now();
      while (attempts[0] !== undefined && attempts[0] < now - 60_000) attempts.shift();
      if (attempts.length >= 5) return response.status(429).json({ error: 'Wait a minute before pairing again' });
      if (!equal(request.body?.code, code)) {
        attempts.push(now);
        return response.status(401).json({ error: 'Enter the pairing code printed by r3' });
      }
    }
    response.json({ token });
  });

  app.get(`${base}/source`, paired, (request, response) => {
    try {
      const root = realpathSync(directory);
      if (request.query.file === undefined) return response.json({ files: files(root) });
      const file = sourcePath(root, request.query.file);
      const source = read(file);
      if (source) response.json(source);
      else response.status(404).json({ error: 'Source file does not exist' });
    } catch (error) { response.status(400).json({ error: (error as Error).message }); }
  });

  app.put(`${base}/source`, paired, json, (request, response) => {
    if (!origin(request)) return response.sendStatus(403);
    const text = request.body?.text;
    const expected = request.body?.version;
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_SOURCE || !(expected === null || typeof expected === 'string' && /^[\da-f]{64}$/.test(expected))) {
      return response.status(400).json({ error: 'Invalid source text or version' });
    }
    try {
      const file = sourcePath(realpathSync(directory), request.query.file);
      if ((read(file)?.version ?? null) !== expected) return response.status(409).json({ error: 'The file changed on the host. Reopen it before saving.' });
      const temporary = path.join(path.dirname(file), `.r3-${randomBytes(12).toString('hex')}.tmp`);
      writeFileSync(temporary, text, { flag: 'wx' });
      try { renameSync(temporary, file); }
      catch (error) { unlinkSync(temporary); throw error; }
      response.json({ text, version: version(text) });
    } catch (error) { response.status(400).json({ error: (error as Error).message }); }
  });
}
