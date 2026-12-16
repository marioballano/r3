import type { Model } from '../../model';
import type { CityFile, CityIdentity } from '../../net/client';
import type { NavEntry } from '../../nav';
import type { ClippyVR } from '../../ui/clippy';
import { hex } from '../../types';
import type { Row } from './screen';
import type { WristDevelopment } from './development';
import { terminal, type WristTerminal } from './terminal';
import { files, type WristFiles } from './files';

export type WristView = 'city' | 'street' | 'constellation' | 'core' | 'room' | 'map' | 'previous';
export type HeadsetMode = 'vr' | 'mr';

/** What WristOS can ask the app to do. */
export interface WristApp {
  pick(): void;
  cancelPick(): void;
  cities(): { current: CityIdentity | null; open: CityFile[]; message: string; busy: boolean };
  changeCity(target: CityFile | 'close'): void;
  /** open a function in the current view (city: select + fly; core: open its core; …), optionally at a call site */
  openFn(fi: number, site?: number): void;
  /** go to an address, wherever we are */
  goto(addr: number): void;
  /** the navigation history around the current entry (oldest first), up to n entries */
  history(n: number): { label: string; current: boolean; go(): void }[];
  back(): void;
  forward(): void;
  street(): void;
  city(): void;
  changeView(view: WristView): void;
}

/** The app's state as WristOS sees it, refreshed a few times a second. */
export interface WristCtx {
  view: 'city' | 'constellation' | 'function' | 'interior';
  /** world scale label (LIFE SIZE, GIANT ×12, TABLETOP) */
  scale: string;
  motion?: string;
  headset: {
    active: HeadsetMode | null;
    supported: ReadonlySet<HeadsetMode>;
    busy: boolean;
    message: string;
    change(mode: HeadsetMode | null): void;
  };
  walking: boolean;
  inside: boolean;
  roomMap: boolean;
  room: { fi: number; floor: number; entry: boolean; addr: number; zeroGravity: boolean } | null;
  model: Model | null;
  ready: boolean;
  terminal: WristTerminal;
  files?: WristFiles;
  file: string;
  sel: number | null;
  seek: number | null;
  app: WristApp;
  /** r2clippy, once the HUD is up */
  clippy: ClippyVR | null;
  live?: WristDevelopment;
}

export interface Item {
  text: string;
  note?: string;
  act(): void;
  active?: boolean;
  disabled?: boolean;
  dismiss?: boolean;
}
export type Entry = Item | { group: string };
export const isItem = (e: Entry): e is Item => 'act' in e;

export interface TabView {
  head: Row[];
  items: Entry[];
  grid?: boolean;
}

export interface Tab {
  name: string;
  view(c: WristCtx): TabView;
}

const VIEW = { city: 'CITY', constellation: 'CONSTELLATION', function: 'CORE', interior: 'BUILDING' } as const;
const short = (s: string) => s.replace(/^sym\.(imp\.)?/, '');

/** the function the wrist talks about: the room's in a building, else the selection */
const focusFn = (c: WristCtx) => (c.room ? c.room.fi : c.sel);

function fnLine(m: Model, fi: number) {
  const f = m.fns[fi];
  return `size ${f.size} · ${f.nbbs} blocks · ▲${m.callers(fi).length} ▼${m.callees(fi).length}`;
}

const status: Tab = {
  name: 'STATUS',
  view(c) {
    const m = c.model;
    const fi = focusFn(c);
    const head: Row[] = [
      { text: `r3 // ${VIEW[c.view]}`, style: 'group' },
      { text: c.file, style: 'body' },
      { text: m && fi !== null ? m.fns[fi].name : 'no selection', style: 'title' },
    ];
    if (c.room) head.push({ text: `floor ${c.room.floor} · ${c.room.entry ? 'entry block' : 'basic block'}`, style: 'body' });
    else if (m && fi !== null) head.push({ text: fnLine(m, fi), style: 'body' });
    const at = c.room ? c.room.addr : c.seek;
    if (at !== null) head.push({ text: `@${hex(at)}`, style: 'addr' });
    head.push({ text: c.motion ?? (c.walking ? 'ON FOOT' : c.scale), style: 'group' });
    if (fi === null && !c.walking) head.push({ text: 'Point and pinch or pull the trigger', style: 'dim' });
    const items: Entry[] = c.ready ? [
      c.walking && !c.inside ? { text: 'City overview', act: () => c.app.city() }
        : { text: c.inside ? 'Return to street' : 'Walk the streets', act: () => c.app.street() },
    ] : [];
    return { head, items };
  },
};

const views: Tab = {
  name: 'VIEWS',
  view(c) {
    const here: WristView = c.roomMap ? 'map' : c.inside ? 'room' : c.walking ? 'street'
      : c.view === 'function' ? 'core' : c.view === 'constellation' ? 'constellation' : 'city';
    const tile = (key: WristView, text: string, enabled = c.ready): Item => ({
      text, active: key === here, disabled: !enabled, dismiss: key !== here || key === 'map',
      act: () => c.app.changeView(key),
    });
    const hasFunctions = c.ready && c.model?.fns.some(f => !f.imp);
    return {
      head: [{ text: c.motion ?? (c.ready ? 'Choose a view' : 'Open a binary first'), style: 'body' }],
      grid: true,
      items: [
        tile('city', 'City overview'), tile('street', 'Street walk', !!hasFunctions),
        tile('constellation', 'Call graph', !!hasFunctions), tile('core', 'Basic block graph', !!hasFunctions),
        tile('room', 'Visit block room', !!hasFunctions), tile('map', c.roomMap ? 'Return to room' : 'Room map', c.ready && !!c.room),
        tile('previous', 'Previous view'),
        { text: 'Forward', dismiss: true, disabled: !c.ready, act: () => c.app.forward() },
      ],
    };
  },
};

const headset: Tab = {
  name: 'XR',
  view(c) {
    const h = c.headset;
    const button = (mode: HeadsetMode, name: string): Item => {
      const active = mode === h.active;
      const supported = active || h.supported.has(mode);
      return {
        text: !supported ? `${name} unavailable` : `${active ? 'Exit' : 'Enter'} ${name}`,
        active, disabled: h.busy || !supported || (c.roomMap && !active),
        act: () => h.change(active ? null : mode),
      };
    };
    return {
      grid: true,
      head: [
        { text: h.active === 'mr' ? 'XR · PASSTHROUGH' : h.active === 'vr' ? 'VR · VIRTUAL WORLD' : 'BROWSER', style: 'title' },
        { text: 'VR surrounds you with the scene.', style: 'body' },
        { text: 'XR shows the scene in your real room.', style: 'body' },
        { text: 'Exit returns to the browser.', style: 'body' },
        { text: h.message || (c.roomMap ? 'Close the room map to switch modes.' : 'If prompted, tap Enter again in the browser.'), style: 'dim' },
      ],
      items: [button('vr', 'VR'), button('mr', 'XR')],
    };
  },
};

const selection: Tab = {
  name: 'SELECT',
  view(c) {
    const m = c.model;
    const fi = focusFn(c);
    if (!m || fi === null) return { head: [{ text: 'no selection', style: 'title' }, { text: 'Point at a tower and pinch or pull the trigger', style: 'dim' }], items: [] };
    const head: Row[] = [
      { text: m.fns[fi].name, style: 'title' },
      { text: fnLine(m, fi), style: 'body' },
    ];
    const items: Entry[] = [];
    const callers = new Map<number, number>();
    for (const s of m.in[fi]) if (!callers.has(s.caller)) callers.set(s.caller, s.site);
    if (callers.size) {
      items.push({ group: `▲ CALLERS (${callers.size})` });
      for (const [caller, site] of [...callers].slice(0, 60)) items.push({ text: short(m.fns[caller].name), note: hex(site), act: () => c.app.openFn(caller, site) });
    }
    const callees = m.callees(fi);
    if (callees.length) {
      items.push({ group: `▼ CALLEES (${callees.length})` });
      for (const callee of callees.slice(0, 60)) items.push({ text: short(m.fns[callee].name), note: hex(m.fns[callee].addr), act: () => c.app.openFn(callee) });
    }
    const strs = m.strOut[fi];
    if (strs.length) {
      items.push({ group: `" STRINGS (${strs.length})` });
      for (const r of strs.slice(0, 60)) {
        const s = m.strings.get(r.vaddr)?.string ?? hex(r.vaddr);
        items.push({ text: `"${s}"`, note: hex(r.site), act: () => c.app.goto(r.site) });
      }
    }
    if (!items.length) head.push({ text: 'no calls or strings', style: 'dim' });
    return { head, items };
  },
};

const ICON = { city: '◌', constellation: '✶', function: '◈', interior: '▥' } as const;

const nav: Tab = {
  name: 'NAV',
  view(c) {
    const h = c.app.history(9).reverse();
    const items: Entry[] = h.map((e) => ({ text: e.label, note: e.current ? 'HERE' : undefined, act: () => (e.current ? undefined : e.go()) }));
    return {
      head: [{ text: 'HISTORY · newest first   « back  » forward', style: 'group' }],
      items: items.length ? items : [{ group: 'nothing visited yet' }],
    };
  },
};

/** Label for a history entry. */
export function historyLabel(entry: NavEntry, name: string | null) {
  const view = entry.map ? 'Map' : entry.walking ? 'Walk' : ICON[entry.view];
  return `${view}${entry.drone ? ' (Drone)' : ''} ${name ? short(name) : 'city'}`;
}

/** one line of a reply for the list */
const gist = (text: string) => {
  const line = text.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
  return line.length > 34 ? `${line.slice(0, 33)}…` : line;
};

/** the end of a long line (a transcript grows at its end) */
const tail = (text: string, n: number) => (text.length > n ? `…${text.slice(-(n - 1))}` : text);

/** Experimental: summon r2clippy beside you and talk to him (point at him + trigger). */
const clippy: Tab = {
  name: 'CLIPPY',
  view(c) {
    const cl = c.clippy;
    if (!cl) return { head: [{ text: 'r2clippy', style: 'title' }, { text: 'open a binary first', style: 'dim' }], items: [] };
    const head: Row[] = [
      { text: 'r2clippy · EXPERIMENTAL', style: 'group' },
      { text: tail(cl.status(), 46), style: cl.isListening ? 'addr' : 'body' },
    ];
    if (cl.isSummoned) head.push({ text: 'point at him + trigger: talk, again: send', style: 'dim' });
    head.push({ text: tail(cl.speechStatus(), 58), style: 'dim' });
    const items: Entry[] = [
      { text: cl.isSummoned ? 'Dismiss Clippy' : 'Summon Clippy', act: () => cl.toggle() },
      { text: cl.isListening ? 'Stop and send' : 'Talk', note: 'or point at him', act: () => cl.talk() },
      { text: 'Voice', note: cl.voiceOn ? 'ON' : 'OFF', act: () => cl.setVoiceEnabled(!cl.voiceOn) },
    ];
    items.push({ text: 'Test voice', act: () => cl.testVoice() });
    if (cl.inConversation) items.push({ text: 'New conversation', act: () => cl.newConversation() });
    const replies = cl.replyTexts;
    if (replies.length) {
      items.push({ group: `REPLIES (${replies.length}) · newest first` });
      for (let i = replies.length - 1; i >= 0 && i >= replies.length - 27; i--) items.push({ text: gist(replies[i]), act: () => cl.openReply(i) });
    }
    return { head, items };
  },
};

const help: Tab = {
  name: 'HELP',
  view(c) {
    const lines = !c.walking
      ? [
          'trigger  select · 2× dive in',
          c.view === 'function' ? 'A visit room  B back  X graph' : 'A core  B back  X graph  Y scale',
          'L stick fly · grip boost',
          'R stick turn · rise / sink',
          c.view === 'function' ? 'R grip + flick  walk the flow' : 'L click depth  R click overview',
          'R grip + A  walk the streets',
        ]
      : [
          'L stick walk / strafe · grip run',
          c.room?.zeroGravity ? 'R stick turn · rise / sink' : 'R stick walk forward / back · turn',
          c.inside ? 'A take the exit you face' : 'walk through a lit arch to enter',
          c.inside ? 'B previous view' : 'A enter the door in front',
          c.inside ? '' : 'B previous view · R grip + A orbit',
          'Hold R stick click · release to jump',
          'X call graph',
        ];
    return {
      head: [
        { text: 'HANDS · CLOSE WRISTOS TO MOVE', style: 'group' },
        { text: 'Point and pinch index to thumb to select', style: 'dim' },
        { text: 'Right thumb on side of index · push hand to walk', style: 'dim' },
        { text: 'Hold still for the ring · lift thumb to jump', style: 'dim' },
        { text: c.walking ? 'Sweep both hands sideways · 30 cm turns about 90°' : 'Two pinches · drag to pan · twist to turn · spread to zoom', style: 'dim' },
        { text: c.walking ? 'Two pinches · pull to walk · twist or slide to turn' : 'Open hands · sweep back to swim · reach forward to reset', style: 'dim' },
        { text: c.walking ? 'Crawl · alternate pulls · push both from rest to reverse' : 'Closed hands · pull one back and push the other to turn', style: 'dim' },
        { text: c.walking ? 'Walk through doors · point and pinch to skip the walk' : 'Hold both hands open, then lower them for street', style: 'dim' },
        { text: 'CONTROLLERS', style: 'group' },
        ...lines.filter(Boolean).map((text): Row => ({ text, style: 'dim' })),
        { text: 'WRIST OS · TAP LEFT FOREARM TO TOGGLE', style: 'group' },
        { text: 'Tap or aim and pinch · grab title bar to move', style: 'dim' },
      ],
      items: [],
    };
  },
};

export const TABS: Tab[] = [views, headset, files, status, selection, nav, help, terminal, clippy];
