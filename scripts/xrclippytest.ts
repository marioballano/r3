// r2clippy in the headset: summon him from the CLIPPY wrist tab, point at him, pull the trigger and
// "talk" (a scripted speech recognizer stands in for the microphone), then check that r2ai's reply
// shows in his bubble and is read out, and that a spoken request moves the view.
// Needs `npm run dev` (or `npm run dev:vr` with R3_URL=https://127.0.0.1:5173), a native r2 with r2ai and a configured model:
//   cc -g -O0 r3c/tests/fixture.c -o /tmp/r3-navigation-fixture
//   npx tsx scripts/xrclippytest.ts [/tmp/r3-navigation-fixture] [outdir]
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';

const BIN = process.argv[2] ?? '/tmp/r3-navigation-fixture';
const OUT = process.argv[3] ?? 'shots/xr-clippy';
const BASE = process.env.R3_URL ?? 'http://127.0.0.1:5173';
mkdirSync(OUT, { recursive: true });

// the page's AudioContext plays the server voice without a real click
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
// R3_URL may be the self-signed HTTPS of `npm run dev:vr`
const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, ignoreHTTPSErrors: true });
await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
// tsx compiles the init function below with esbuild's keepNames helper: give the page one
await page.addInitScript({ content: 'window.__name = (f) => f;' });
// the microphone: each start() "hears" the next line of window.__speech; speech synthesis is recorded
await page.addInitScript(() => {
  const w = window as unknown as Record<string, unknown>;
  w.__speech = [] as string[];
  w.__spoken = [] as string[];
  class FakeRecognition {
    lang = '';
    interimResults = false;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    onresult: ((e: { results: unknown }) => void) | null = null;
    private live = false;
    start() {
      this.live = true;
      const said = (w.__speech as string[]).shift() ?? '';
      setTimeout(() => this.onstart?.(), 20);
      setTimeout(() => {
        if (!this.live) return;
        const words = said.split(' ');
        const half = words.slice(0, Math.ceil(words.length / 2)).join(' ');
        this.onresult?.({ results: [Object.assign([{ transcript: half }], { isFinal: false })] });
      }, 300);
      setTimeout(() => {
        if (!this.live) return;
        if (said) this.onresult?.({ results: [Object.assign([{ transcript: said }], { isFinal: true })] });
        else this.onerror?.({ error: 'no-speech' });
        this.stop();
      }, 900);
    }
    stop() {
      if (!this.live) return;
      this.live = false;
      setTimeout(() => this.onend?.(), 10);
    }
    abort() { this.stop(); }
  }
  w.SpeechRecognition = FakeRecognition;
  const synth = {
    speak(u: SpeechSynthesisUtterance) {
      (w.__spoken as string[]).push(u.text);
      setTimeout(() => u.onstart?.(new Event('start') as SpeechSynthesisEvent), 10);
      setTimeout(() => u.onend?.(new Event('end') as SpeechSynthesisEvent), 200);
    },
    speaking: false,
    pending: false,
    paused: false,
    cancel() {},
    resume() {},
    getVoices: () => [],
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
});
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => m.type() === 'error' && !m.text().includes('WebSocket') && errors.push(`console: ${m.text().slice(0, 300)}`));

let fails = 0;
let checks = 0;
const ev = <T>(js: string) => page.evaluate(js) as Promise<T>;
const check = (ok: boolean, what: string, info?: unknown) => {
  checks++;
  if (!ok) fails++;
  console.log(`   ${ok ? '✓' : '✖'} ${what}${info !== undefined ? ' ' + JSON.stringify(info) : ''}`);
};
const step = (s: string) => console.log(`▸ ${s}`);
const shot = (n: string) => page.screenshot({ path: `${OUT}/${n}.png` });
const frames = async (n = 3) => {
  const f0 = await ev<number>(`__xr.frames`);
  await page.waitForFunction(`__xr.frames >= ${f0 + n}`, null, { timeout: 30_000 });
};
const OS = 'window.__r3.xr.os';
let CLIPPY_TAB = -1;
const AV = 'window.__r3.xr.clippy';
const CL = 'window.__r3.clippy';
/** the wrist screen's text (its last drawn frame) */
const wrist = () => ev<string>(`${OS}.text`);
/** point the right controller at Clippy (or `dy` metres above him: his bubble) */
const aimAtClippy = (dy = 0) =>
  ev(`(() => {
    const sc = window.__r3.world.engine.scene, rig = sc.getObjectByName('xr-rig'), V = sc.position.constructor, M = sc.matrix.constructor;
    const root = sc.getObjectByName('r2clippy-xr');
    root.updateWorldMatrix(true, false);
    const target = rig.worldToLocal(root.getWorldPosition(new V())).add(new V(0, ${dy}, 0));
    const from = new V(0.2, 1.3, -0.15);
    const m = new M().lookAt(from, target, new V(0, 1, 0)).setPosition(from);
    __xr.state.override = { right: Array.from(m.elements) };
  })()`);
const waitFor = async (js: string, timeout: number, what: string) => {
  try {
    await page.waitForFunction(js, null, { timeout, polling: 250 });
    return true;
  } catch {
    check(false, `${what} (timed out)`);
    return false;
  }
};

try {
  step(`load ${BIN}`);
  await page.goto(`${BASE}/?open=${encodeURIComponent(BIN)}&auto=1`);
  await page.waitForFunction(`window.__r3 && window.__r3.ready && !window.__r3.busy`, null, { timeout: 180_000 });
  await page.waitForTimeout(1500);

  CLIPPY_TAB = await ev<number>(`import('/src/xr/wrist/tabs.ts').then((m) => m.TABS.findIndex((t) => t.name === 'CLIPPY'))`);

  step('enter VR');
  await page.locator('.xrbar button', { hasText: 'VR' }).click();
  await page.waitForFunction(`window.__r3.world.engine.presenting`, null, { timeout: 20_000 });
  await frames(10);
  check(!(await ev<boolean>(`!!window.__r3.world.engine.scene.getObjectByName('r2clippy-xr')?.visible`)), 'no Clippy until summoned');

  step('CLIPPY wrist tab');
  await ev(`(() => { const xr = window.__r3.xr; ${OS}.setTab(${CLIPPY_TAB}); ${OS}.show(xr.headLocal, xr.headLocalQ); })()`);
  await ev(`${OS}.press('down')`); // any key redraws now
  await frames(4);
  let text = await wrist();
  check(text.includes('CLIPPY') && text.includes('Summon Clippy') && text.includes('EXPERIMENTAL'), 'the tab offers to summon him', text.slice(0, 200));
  await ev(`${OS}.press('1')`);
  await frames(30);
  const placed = await ev<{ visible: boolean; dist: number; figure: boolean }>(`(() => {
    const sc = window.__r3.world.engine.scene, rig = sc.getObjectByName('xr-rig'), root = sc.getObjectByName('r2clippy-xr');
    const xr = window.__r3.xr;
    return { visible: root.visible, dist: +root.position.distanceTo(xr.headLocal).toFixed(2), figure: !!sc.getObjectByName('r2clippy-figure') };
  })()`);
  check(placed.visible && placed.figure, 'summoned: the paperclip floats in the scene', placed);
  check(placed.dist > 0.5 && placed.dist < 1.2, 'at arm’s length from the head', placed.dist);
  await frames(4);
  text = await wrist();
  check(text.includes('Dismiss Clippy') && text.includes('Talk'), 'the tab now offers to dismiss and talk');
  await ev(`${OS}.hide()`);
  await shot('01-summoned');

  step('point at Clippy');
  await aimAtClippy();
  await frames(6);
  check(await ev<boolean>(`${AV}.hovering`), 'the ray is on him');
  check(await ev<boolean>(`window.__r3.world.xrPickOff`), 'and the world doesn’t pick through him');

  step('talk: "which binary is open and how many functions"');
  await ev(`window.__speech.push('Which binary is open and how many functions does it have?')`);
  await ev(`__xr.select('right')`);
  await frames(3);
  check(await ev<boolean>(`${CL}.isListening`), 'the trigger starts listening');
  await waitFor(`${CL}.vrFrame()?.listening && ${CL}.vrFrame().text.startsWith('Which binary')`, 10_000, 'the bubble shows what he hears');
  await shot('02-listening');
  const replied = await waitFor(`${CL}.replyTexts.length > 0`, 180_000, 'r2ai answered');
  if (replied) {
    const reply = await ev<string>(`${CL}.replyTexts[0]`);
    console.log(`     A: ${reply.replace(/\s+/g, ' ').slice(0, 200)}`);
    check(/fixture/i.test(reply), 'the reply names the open binary');
    await frames(10);
    const bubble = await ev<{ visible: boolean; label: string }>(`({ visible: !!window.__r3.world.engine.scene.getObjectByName('r2clippy-bubble')?.visible, label: ${CL}.vrFrame()?.label ?? '' })`);
    check(bubble.visible && bubble.label.includes('r2ai'), 'the reply is in his bubble', bubble);
    check(await ev<boolean>(`window.__spoken.some((t) => /fixture/i.test(t))`), 'and read out');
    await shot('03-reply');
  }

  step('talk: "take me to the main function"');
  await ev(`window.__speech.push('Take me to the main function.')`);
  await aimAtClippy();
  await frames(4);
  await ev(`__xr.select('right')`);
  if (await waitFor(`${CL}.replyTexts.length > 1`, 180_000, 'r2ai answered again')) {
    await waitFor(`!window.__r3.busy && !window.__r3.world.rig.flying`, 30_000, 'the view settled');
    const sel = await ev<string | null>(`window.__r3.sel === null ? null : window.__r3.model.fns[window.__r3.sel].name`);
    check(!!sel && /(^|\.)main$/.test(sel), 'the spoken request moved the selection to main', sel);
    check(await ev<boolean>(`window.__r3.world.engine.presenting`), 'still in the headset');
    await shot('04-navigated');
  }

  step('reply history on the wrist');
  await ev(`(() => { const xr = window.__r3.xr; ${OS}.setTab(${CLIPPY_TAB}); ${OS}.show(xr.headLocal, xr.headLocalQ); })()`);
  await ev(`${OS}.press('down')`);
  await frames(4);
  text = await wrist();
  check(text.includes('REPLIES (2)') && text.includes('New conversation'), 'replies and New conversation listed');

  step('a browser without speech synthesis (the Quest): r3’s server voice');
  await ev(`(() => { ${CL}.speech = undefined; window.__ttsBytes = 0; })()`);
  await page.route('**/api/tts', async (route) => {
    const response = await route.fetch();
    const body = await response.body();
    await page.evaluate(`window.__ttsBytes = ${body.length}`);
    await route.fulfill({ response, body });
  });
  await ev(`(() => { ${OS}.tab = ${CLIPPY_TAB}; })()`);
  await ev(`${OS}.press('down')`);
  await frames(4);
  check((await wrist()).includes('Test voice'), 'the tab offers a voice test');
  await ev(`${CL}.testVoice()`);
  await waitFor(`${CL}.speechStatus().includes('speaking (server voice)')`, 20_000, 'speaking with the server voice');
  check(await ev<boolean>(`${CL}.addressing`), 'he is addressing you while it plays');
  check((await ev<number>(`window.__ttsBytes`)) > 10_000, 'the server sent a WAV', await ev<number>(`window.__ttsBytes`));
  await waitFor(`${CL}.speechStatus().includes('spoke (server voice)')`, 20_000, 'the server voice finished');
  await ev(`${OS}.press('down')`); // redraw now
  await frames(4);
  const speechLine = (await wrist()).match(/speech: [^"]*/)?.[0];
  check(speechLine === 'speech: no browser TTS · spoke (server voice)', 'the wrist says which voice he uses', speechLine);

  step('dismiss from the wrist');
  await ev(`${OS}.press('1')`);
  await frames(40);
  check(!(await ev<boolean>(`window.__r3.world.engine.scene.getObjectByName('r2clippy-xr').visible`)), 'gone');

  step('exit');
  await ev(`__xr.session.end()`);
  await frames(2).catch(() => {});
  await page.waitForTimeout(500);
  check(!(await ev<boolean>(`window.__r3.world.engine.presenting`)), 'session ended');
  check(errors.length === 0, 'no page errors', errors.slice(0, 5));
} finally {
  await browser.close();
}
console.log(`\n${checks - fails}/${checks} checks passed${fails ? `, ${fails} failed` : ''}`);
process.exit(fails ? 1 : 0);
