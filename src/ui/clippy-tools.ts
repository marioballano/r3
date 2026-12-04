// Tools r2clippy offers the model through r2ai's frontend tools: r2ai asks for one, r3 runs it
// against the loaded binary or the 3D view, and the JSON result goes back to the model.
import type { Model } from '../model';
import { hex, type InfoMsg } from '../types';
import type { PaletteItem } from './palette';
import type { Tab } from './inspector';

export type ClippyView = 'city' | 'walk' | 'callgraph' | 'core' | 'drone' | 'room_map' | 'overview';
export type FocusView = 'city' | 'callgraph' | 'core';

export interface ClippyStatus {
  ready: boolean;
  view: string;
  camera: string;
  selected: number | null;
  seek: number | null;
  depth: number;
  inspector: boolean;
  /** inside a building: its function and the basic block of the room */
  room: { fi: number; block: number } | null;
}

/** What the app lends the tools: its data and its navigation primitives. */
export interface ClippyHost {
  model(): Model | null;
  info(): InfoMsg | null;
  status(): ClippyStatus;
  /** palette items ranked for `query` (no commands) */
  search(query: string, limit: number): PaletteItem[];
  /** evaluate an r2 expression to an address */
  resolve(expr: string): Promise<number | null>;
  /** wait until no camera transition or navigation is running */
  settle(): Promise<void>;
  /** show a function: in the current view, or in a given one */
  focus(fi: number, view?: FocusView, addr?: number): Promise<void>;
  goto(addr: number): Promise<void>;
  view(view: ClippyView): Promise<void>;
  highlight(what: 'strings' | 'imports' | 'entropy'): Promise<void>;
  history(direction: 'back' | 'forward'): Promise<void>;
  inspector(open: boolean, tab?: Tab): void;
  tour(): void;
}

const fn = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const str = (description: string, values?: readonly string[]) => (values ? { type: 'string', description, enum: values } : { type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });

const VIEWS = ['city', 'walk', 'callgraph', 'core', 'drone', 'room_map', 'overview'] as const;
const FOCUS_VIEWS = ['city', 'callgraph', 'core'] as const;
const SORTS = ['size', 'callers', 'callees', 'complexity', 'blocks', 'address'] as const;
const KINDS = ['fn', 'imp', 'str', 'sec', 'sym', 'flag', 'addr'] as const;
const TABS = ['disasm', 'pseudo', 'xrefs', 'info'] as const;

export const CLIPPY_TOOLS = [
  fn('get_state', 'Current r3 state: the open binary (path, format, arch, size), counts of functions, imports, strings, sections and symbols, the current view and camera, the selected function and the seek address. Use it for exact numbers about the binary.'),
  fn('search', 'Fuzzy search the binary like the r3 palette: functions, imports, strings, sections, symbols, flags and addresses.', {
    query: str('Text to search for'),
    kind: str('Only this kind of result', KINDS),
    limit: int('Maximum results (default 10, at most 30)'),
  }, ['query']),
  fn('function_info', 'Details of one function: address, size, basic blocks, cyclomatic complexity, instructions, arguments, signature, callers, callees and the strings it references.', {
    target: str('Function name (e.g. main, sym.imp.puts) or an address inside it'),
  }, ['target']),
  fn('list_functions', 'Rank the binary\'s functions, for questions like the biggest function or the most called one.', {
    sort: str('Ranking key (default size)', SORTS),
    limit: int('How many (default 15, at most 50)'),
    filter: str('Only names containing this text'),
    include_imports: { type: 'boolean', description: 'Include imported functions (default false)' },
  }),
  fn('navigate', 'Move the r3 3D view to a function, address, symbol or string. With view, also switch to the city, the call graph or the control-flow core of that function.', {
    target: str('Function name, symbol, string text, or address / r2 expression such as 0x818 or main+16'),
    view: str('View to show it in (default: stay in the current one)', FOCUS_VIEWS),
  }, ['target']),
  fn('open_view', 'Switch the r3 view. city: the binary as a city. walk: on foot in the streets. callgraph: call graph of the selected function. core: its control-flow graph. drone: free flight. room_map: map of the building you are in. overview: frame the whole city.', {
    view: str('View to open', VIEWS),
  }, ['view']),
  fn('highlight', 'Highlight something in the city: string references, import relays or the entropy halo.', {
    what: str('What to highlight', ['strings', 'imports', 'entropy']),
  }, ['what']),
  fn('history', 'Go back or forward in the r3 navigation history.', {
    direction: str('Direction', ['back', 'forward']),
  }, ['direction']),
  fn('inspector', 'Open or close the Inspector panel for the selected function, optionally on a tab.', {
    open: { type: 'boolean', description: 'true to open, false to close' },
    tab: str('Tab to show', TABS),
  }, ['open']),
  fn('start_tour', 'Start the cinematic tour of the city.'),
];

const SAFE_EXPR = /^[\w.$+\-*/\s:]+$/;
const clamp = (n: unknown, def: number, max: number) => (Number.isInteger(n) && (n as number) > 0 ? Math.min(n as number, max) : def);

/** Find a function from a name the model typed: exact, case-insensitive, then a dotted suffix (main → sym.main). */
export function findFunction(m: Model, name: string): number {
  const exact = m.index(name);
  if (exact >= 0) return exact;
  const low = name.toLowerCase();
  let suffix = -1;
  for (let i = 0; i < m.fns.length; i++) {
    const n = m.fns[i].name.toLowerCase();
    if (n === low) return i;
    if (suffix < 0 && n.endsWith(`.${low}`)) suffix = i;
  }
  return suffix;
}

/** Resolve a target to a function index, or a bare address outside any function. */
async function locate(host: ClippyHost, m: Model, target: string): Promise<{ fi: number; addr?: number } | null> {
  const t = target.trim();
  if (!t) return null;
  const named = findFunction(m, t);
  if (named >= 0) return { fi: named };
  let addr: number | null = null;
  if (/^0x[0-9a-f]+$/i.test(t)) addr = parseInt(t, 16);
  else if (/^\d+$/.test(t)) addr = Number(t);
  else if (SAFE_EXPR.test(t)) addr = await host.resolve(t);
  if (addr !== null && addr > 0) {
    const fi = m.fnAt(addr);
    return { fi, addr: fi >= 0 && m.fns[fi].addr === addr ? undefined : addr };
  }
  return null;
}

function stringsByAddr(info: InfoMsg | null) {
  return new Map((info?.strings ?? []).map((s) => [s.vaddr, s.string]));
}

function describe(host: ClippyHost) {
  const m = host.model();
  const s = host.status();
  const sel = s.selected !== null && m ? m.fns[s.selected] : null;
  return {
    view: s.view,
    camera: s.camera,
    selected: sel ? { name: sel.name, address: hex(sel.addr) } : null,
    seek: s.seek === null ? null : hex(s.seek),
    ...(s.room && m ? { room: { function: m.fnName(s.room.fi), basic_block: hex(s.room.block) } } : {}),
  };
}

const cut = (names: string[], max: number) => (names.length > max ? [...names.slice(0, max), `… ${names.length - max} more`] : names);

async function run(host: ClippyHost, name: string, args: Record<string, unknown>): Promise<unknown> {
  const m = host.model();
  const info = host.info();
  if (!m || !info || !host.status().ready) return { error: 'No binary is loaded yet' };
  switch (name) {
    case 'get_state': {
      const bin = info.info?.bin;
      const fns = m.fns.filter((f) => !f.imp).length;
      return {
        binary: {
          path: info.path, format: info.format ?? bin?.class ?? null, arch: bin?.arch ?? null, bits: bin?.bits ?? null,
          os: bin?.os ?? null, size: info.size, stripped: bin?.stripped ?? null, sha256: info.hash,
        },
        counts: {
          functions: fns, imported_functions: m.fns.length - fns, imports: info.imports.length, strings: info.strings.length,
          sections: info.sections.length, symbols: info.symbols.length,
        },
        ...describe(host),
        focus_depth: host.status().depth,
        inspector_open: host.status().inspector,
      };
    }
    case 'search': {
      const kind = KINDS.includes(args.kind as never) ? (args.kind as PaletteItem['kind']) : null;
      const limit = clamp(args.limit, 10, 30);
      const items = host.search(String(args.query ?? ''), kind ? 400 : limit).filter((it) => !kind || it.kind === kind).slice(0, limit);
      return { results: items.map((it) => ({ kind: it.kind, name: it.label, detail: it.detail ?? '' })) };
    }
    case 'function_info': {
      const at = await locate(host, m, String(args.target ?? ''));
      if (!at || at.fi < 0) return { error: `No function matches "${args.target}"` };
      const f = m.fns[at.fi];
      const strings = stringsByAddr(info);
      const used = [...new Set(m.strOut[at.fi].map((r) => strings.get(r.vaddr)).filter((s): s is string => !!s))];
      return {
        name: f.name, address: hex(f.addr), size: f.size, basic_blocks: f.nbbs, cyclomatic_complexity: f.cc,
        instructions: f.ninstrs, arguments: f.nargs, signature: f.sig || null, imported: f.imp,
        callers: cut(m.callers(at.fi).map((i) => m.fnName(i)), 25),
        callees: cut(m.callees(at.fi).map((i) => m.fnName(i)), 25),
        strings: cut(used.map((s) => (s.length > 80 ? `${s.slice(0, 80)}…` : s)), 15),
      };
    }
    case 'list_functions': {
      const sort = SORTS.includes(args.sort as never) ? (args.sort as (typeof SORTS)[number]) : 'size';
      const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : '';
      const key = (i: number) => {
        const f = m.fns[i];
        return sort === 'size' ? f.size : sort === 'callers' ? m.callers(i).length : sort === 'callees' ? m.callees(i).length
          : sort === 'complexity' ? f.cc : sort === 'blocks' ? f.nbbs : -f.addr;
      };
      const picked = m.fns.map((_, i) => i)
        .filter((i) => (args.include_imports === true || !m.fns[i].imp) && (!filter || m.fns[i].name.toLowerCase().includes(filter)))
        .sort((a, b) => key(b) - key(a))
        .slice(0, clamp(args.limit, 15, 50));
      return {
        sorted_by: sort,
        functions: picked.map((i) => ({
          name: m.fns[i].name, address: hex(m.fns[i].addr), size: m.fns[i].size, callers: m.callers(i).length,
          callees: m.callees(i).length, complexity: m.fns[i].cc,
        })),
      };
    }
    case 'navigate': {
      const target = String(args.target ?? '');
      const view = FOCUS_VIEWS.includes(args.view as never) ? (args.view as FocusView) : undefined;
      let at = await locate(host, m, target);
      if (!at) {
        const hit = host.search(target, 1)[0];
        if (!hit) return { error: `Nothing matches "${target}"` };
        const fi = hit.kind === 'fn' || hit.kind === 'imp' ? m.index(hit.label) : -1;
        if (fi >= 0) at = { fi };
        else {
          await host.settle();
          hit.run();
          await host.settle();
          return { ok: true, went_to: `${hit.kind} ${hit.label}`, ...describe(host) };
        }
      }
      if (at.fi < 0) {
        if (at.addr === undefined) return { error: `Nothing matches "${target}"` };
        await host.goto(at.addr);
        return { ok: true, went_to: hex(at.addr), note: 'address is outside any analysed function', ...describe(host) };
      }
      await host.focus(at.fi, view, at.addr);
      return { ok: true, went_to: m.fns[at.fi].name, ...describe(host) };
    }
    case 'open_view': {
      const view = VIEWS.includes(args.view as never) ? (args.view as ClippyView) : null;
      if (!view) return { error: `Unknown view "${args.view}"` };
      await host.view(view);
      return { ok: true, ...describe(host) };
    }
    case 'highlight': {
      const what = args.what;
      if (what !== 'strings' && what !== 'imports' && what !== 'entropy') return { error: `Unknown highlight "${what}"` };
      await host.highlight(what);
      return { ok: true, highlighted: what, ...describe(host) };
    }
    case 'history': {
      await host.history(args.direction === 'forward' ? 'forward' : 'back');
      return { ok: true, ...describe(host) };
    }
    case 'inspector': {
      const tab = TABS.includes(args.tab as never) ? (args.tab as Tab) : undefined;
      host.inspector(args.open !== false, tab);
      return { ok: true, inspector_open: host.status().inspector };
    }
    case 'start_tour':
      host.tour();
      return { ok: true, note: 'the tour runs on its own; any navigation stops it' };
  }
  return { error: `Unknown tool "${name}"` };
}

/** Run one tool call and return its result as the JSON text the model reads. */
export async function runClippyTool(host: ClippyHost, name: string, args: unknown): Promise<string> {
  try {
    const result = await run(host, name, args && typeof args === 'object' ? (args as Record<string, unknown>) : {});
    return JSON.stringify(result);
  } catch (error) {
    return JSON.stringify({ error: (error as Error).message || String(error) });
  }
}
