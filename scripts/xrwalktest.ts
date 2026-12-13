// Exercise both routes from the conditional in r3c/tests/fixture.c with the real rig and collisions.
// With npm run dev running, use tsx scripts/xrwalktest.ts /path/to/compiled/fixture
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ channel: process.env.R3_CHROME_CHANNEL,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 500 }, ignoreHTTPSErrors: true });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
  const base = process.env.R3_URL ?? 'http://127.0.0.1:5173';
  const file = process.argv[2] ?? '/tmp/r3-navigation-fixture';
  await page.goto(base + '/?auto=1&open=' + encodeURIComponent(file));
  await page.waitForFunction('window.__r3?.ready && !__r3.busy && !__r3.world.rig.flying');
  await page.locator('.xrbar button', { hasText: 'VR' }).click();
  await page.waitForFunction('__xr.frames >= 5');
  await page.evaluate(`(async () => {
    const a = __r3;
    const fn = a.model.fns.findIndex(f => f.name.includes('decode') && !f.imp);
    if (fn < 0) throw new Error('fixture needs a decode function');
    await a.openRoom(fn, undefined, 'quick');
  })()`);
  const walk = async (label: string, side: string, offset: number) => {
    const result = await page.evaluate<{ corridor: boolean; expected: number; actual: number; inPassage: boolean }>(`(async () => {
      const {world: w, xr} = __r3, room = w.room;
      const door = room.exits.find(d => d.label.startsWith('${label}'));
      if (!door) throw new Error('no ${label} exit');
      const target = room.doorwayPosition(door);
      const start = target.clone();
      start.x += ${offset};
      start.z -= door.nz * 2;
      w.rig.place(start, target.clone().setX(start.x));
      const expected = door.destination?.block.addr;
      const input = y => __xr.stick('${side}', 0, y);
      let corridor = false;
      input(-1);
      for (let i = 0; i < 720 && w.room === room; i++) {
        xr.before(1 / 60);
        corridor ||= w.inCorridor;
        await Promise.resolve();
        if (w.rig.walkBlocked) await new Promise(resolve => setTimeout(resolve, 5));
      }
      input(0);
      return { expected, actual: w.room.block.addr, corridor, eye: xr.headWorld().toArray(), target: target.toArray(), inPassage: w.inPassage };
    })()`);
    console.log(label, side, result);
    assert.ok(result.corridor, 'entered the corridor');
    assert.equal(result.actual, result.expected, 'reached the connected room');
    assert.ok(!result.inPassage);
    await page.waitForFunction('!__r3.busy');
  };
  await walk('TRUE', 'left', -0.7);
  await walk('BACK', 'left', 0);
  await walk('FALSE', 'right', 0.7);
  await walk('BACK', 'right', 0);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
