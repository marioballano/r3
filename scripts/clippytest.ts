// r2clippy tools, with npm run dev:
// cc -g -O0 r3c/tests/fixture.c -o /tmp/r3-navigation-fixture
// npx tsx scripts/clippytest.ts /tmp/r3-navigation-fixture
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const bin = process.argv[2] ?? '/tmp/r3-navigation-fixture';
const url = process.env.R3_URL ?? 'http://127.0.0.1:5173';
const browser = await chromium.launch({
  channel: process.env.R3_CHROME_CHANNEL,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));

const app = 'window.__r3';
const world = `${app}.world`;
const waitFor = (expression: string, timeout = 20_000) => page.waitForFunction(expression, undefined, { timeout });
/** run one Clippy tool in the page, the way a model's call would */
const tool = async <T = Record<string, any>>(name: string, args: Record<string, unknown> = {}) => JSON.parse(await page.evaluate<string>(
  `import('/src/ui/clippy-tools.ts').then(({ runClippyTool }) => runClippyTool(${app}.clippyHost(), ${JSON.stringify(name)}, ${JSON.stringify(args)}))`,
)) as T;

try {
  await page.goto(`${url}/?open=${encodeURIComponent(bin)}`);
  await page.getByRole('button', { name: 'JACK IN' }).click();
  await waitFor(`${app}.ready && !${app}.busy`);

  console.log('▸ read tools');
  const state = await tool('get_state');
  assert.equal(state.binary.path, bin);
  assert.equal(state.view, 'city');
  const total = await page.evaluate<number>(`${app}.model.fns.filter((f) => !f.imp).length`);
  assert.equal(state.counts.functions, total);
  assert.ok(state.counts.strings > 0 && state.counts.imports > 0, JSON.stringify(state.counts));

  const found = await tool('search', { query: 'main', kind: 'fn' });
  // the fixture has debug info, so r2 names it dbg.main; tools accept the bare name too
  const main = found.results.find((r: { name: string }) => /(^|\.)main$/.test(r.name))?.name;
  assert.ok(main, JSON.stringify(found));
  const info = await tool('function_info', { target: 'main' });
  assert.equal(info.name, main);
  assert.ok(info.callees.length > 0, JSON.stringify(info));
  const byAddr = await tool('function_info', { target: info.address });
  assert.equal(byAddr.name, main);
  const biggest = await tool('list_functions', { sort: 'size', limit: 3 });
  assert.equal(biggest.functions.length, 3);
  assert.ok(biggest.functions[0].size >= biggest.functions[2].size);
  assert.ok((await tool('function_info', { target: 'no_such_function_here' })).error);

  console.log('▸ action tools');
  const nav = await tool('navigate', { target: 'main' });
  assert.equal(nav.went_to, main);
  assert.equal(nav.selected?.name, main);
  const graph = await tool('navigate', { target: 'main', view: 'callgraph' });
  assert.equal(graph.view, 'callgraph', JSON.stringify(graph));
  assert.equal(await page.evaluate(`${world}.view`), 'constellation');
  const core = await tool('open_view', { view: 'core' });
  assert.equal(core.view, 'core', JSON.stringify(core));
  const back = await tool('history', { direction: 'back' });
  assert.equal(back.view, 'callgraph', JSON.stringify(back));
  const city = await tool('open_view', { view: 'city' });
  assert.equal(city.view, 'city', JSON.stringify(city));
  const hl = await tool('highlight', { what: 'strings' });
  assert.equal(hl.ok, true);
  const ins = await tool('inspector', { open: true, tab: 'xrefs' });
  assert.equal(ins.inspector_open, true);
  const byExpr = await tool('navigate', { target: `${info.address}+1`, view: 'core' });
  assert.equal(byExpr.view, 'core', JSON.stringify(byExpr));
  assert.equal(byExpr.selected?.name, main);

  assert.deepEqual(errors, []);
  console.log('r2clippy tool checks passed.');
} finally {
  await browser.close();
}
