// Exercise the WristOS file operations against a real local radare2 session.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBinary } from '../server/fsbrowse.js';
import { R2Pipe } from '../server/r2pipe.js';
import { CommandSession } from '../src/net/session.js';
import type { BinInfo } from '../src/types.js';

const target = await resolveBinary('/bin/echo');
const dir = await mkdtemp(join(tmpdir(), 'r3-cities-'));
const pipe = new R2Pipe(target.path, ['-e', 'bin.relocs.apply=true']);
let failRead = false;
const session = new CommandSession({
  cmd: (command, timeout) => {
    if (failRead && command === 'ij') throw new Error('test read failure');
    return pipe.cmd(command, timeout);
  },
  close: () => pipe.kill(),
}, { ...target, hash: '' });
const active = async () => (await session.query<BinInfo>('ij'))?.core?.file;
try {
  await pipe.waitReady();
  await session.open(target.path, 'aa');
  const [first] = await session.listCities();
  const filename = join(dir, 'second file ; example');
  await copyFile('/bin/date', filename);
  const { path } = await resolveBinary(filename);

  failRead = true;
  await assert.rejects(session.refreshCities({ add: path }, first), /test read failure/);
  failRead = false;
  assert.equal(await active(), first.path);
  assert.equal((await session.listCities()).length, 1);

  const added = await session.refreshCities({ add: path }, first);
  assert.ok(added);
  assert.equal(await active(), path);
  assert.deepEqual(added.neighbors.map(city => city.path), [first.path]);
  const second = { fd: added.fd, path };
  assert.equal((await session.refreshCities({ add: path }, second))?.fd, added.fd);
  assert.equal((await session.listCities()).length, 2);
  await session.refreshCities(first, second);
  assert.equal(await active(), first.path);
  await assert.rejects(session.refreshCities('close', { fd: second.fd, path: first.path }), /no longer open/);
  const remaining = await session.refreshCities('close', first);
  assert.equal(remaining?.fd, second.fd);
  assert.equal(remaining?.neighbors.length, 0);
  assert.equal(await active(), path);
  assert.equal((await session.listCities()).length, 1);
  assert.equal(await session.refreshCities('close', second), null);
  assert.equal(pipe.alive, false);
  console.log('City add, rollback, duplicate selection, switch and close passed');
} finally {
  session.close();
  await rm(dir, { recursive: true, force: true });
}
