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
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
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

  // The rest asks the model configured for r2ai (R3_CLIPPY_LLM=0 skips it).
  if (process.env.R3_CLIPPY_LLM !== '0') {
    await tool('open_view', { view: 'city' });
    await page.evaluate(`(() => {
      const clippy = ${app}.clippy;
      clippy.setVoiceEnabled(false);
      window.__clippySteps = [];
      // record every step line the bubble shows while Clippy works
      new MutationObserver(() => {
        const label = document.querySelector('.r2clippy-label')?.textContent;
        const text = document.querySelector('.r2clippy-text')?.textContent ?? '';
        if (label?.includes('working')) for (const line of text.split('\\n')) if (!window.__clippySteps.includes(line)) window.__clippySteps.push(line);
      }).observe(document.querySelector('.r2clippy'), { subtree: true, childList: true, characterData: true });
    })()`);
    await waitFor(`${app}.clippy.session && ${app}.clippy.session.source`);
    const ask = async (question: string, afterSend?: () => Promise<unknown>) => {
      const before = await page.evaluate<number>(`${app}.clippy.replies.length`);
      await page.evaluate(`window.__clippySteps = []`);
      await page.keyboard.press('!');
      await page.getByRole('textbox', { name: 'Question for Clippy' }).fill(question);
      await page.keyboard.press('Enter');
      await afterSend?.();
      await waitFor(`${app}.clippy.replies.length > ${before}`, 120_000);
      const reply = await page.evaluate<string>(`${app}.clippy.replies.at(-1).text`);
      const steps = await page.evaluate<string[]>('window.__clippySteps');
      console.log(`  Q: ${question}\n  steps: ${steps.join(' | ')}\n  A: ${reply.replace(/\s+/g, ' ').slice(0, 300)}`);
      return { reply, steps };
    };

    console.log('▸ model: facts come from the r3 tools');
    const facts = await ask('Which binary is open and how many functions does it have?');
    assert.ok(facts.reply.includes('r3-navigation-fixture'), facts.reply);
    assert.ok(facts.reply.includes(String(total)), `expected ${total} functions: ${facts.reply}`);
    assert.ok(facts.steps.some((s) => s.startsWith('get state')), facts.steps.join(' | '));

    console.log('▸ model: navigation');
    await ask('Take me to the main function and open its call graph.');
    await waitFor(`!${app}.busy && ${world}.view === 'constellation'`);
    assert.equal(await page.evaluate(`${app}.model.fns[${app}.sel].name`), main);

    console.log('▸ model: a follow-up continues the conversation');
    const thread = await page.evaluate<number>(`${app}.clippy.session.conversation`);
    const followUp = await ask('And which functions does it call?');
    assert.notEqual(await page.evaluate<number>(`${app}.clippy.session.conversation`), thread);
    const callees = (info.callees as string[]).map((n) => n.split('.').at(-1)!);
    assert.ok(callees.some((n) => followUp.reply.includes(n)), `expected one of ${callees.join(', ')}: ${followUp.reply}`);

    console.log('▸ model: r2cmd');
    const disasm = await ask('Use radare2 to disassemble main and tell me its first instruction.');
    assert.ok(disasm.steps.some((s) => s.startsWith('r2 ›')), disasm.steps.join(' | '));

    console.log('▸ model: answers and speaks in the language of the question');
    await page.evaluate(`window.__spoken = []; speechSynthesis.speak = (u) => { window.__spoken.push(u.lang); setTimeout(() => u.onend?.(), 0); }`);
    const spanish = await ask('¿Cuántas strings tiene este binario?', () => page.evaluate(`${app}.clippy.setVoiceEnabled(true)`));
    await waitFor('window.__spoken.length > 0');
    assert.match(await page.evaluate<string>('window.__spoken[0]'), /^es\b/);
    assert.ok(spanish.reply.includes(String(state.counts.strings)), `expected ${state.counts.strings} strings: ${spanish.reply}`);
    await page.evaluate(`${app}.clippy.setVoiceEnabled(false)`);
    assert.deepEqual(errors, []);
    console.log('r2clippy model checks passed.');
  }
} finally {
  await browser.close();
}
