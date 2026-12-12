import type { LiveWorld } from '../../live/client';
import type { LiveSource } from '../../live/source';
import type { Tab, TabView } from './tabs';

export interface WristDevelopment {
  world: LiveWorld;
  source: LiveSource;
  target: { file: string; label: string } | null;
}

const KEYS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789(){}[]<>.,:;=!?+-*/%&|_^~$#@`\'"\\';

function editor(source: LiveSource): TabView {
  const { cursor, lineStart, lineEnd, text } = source;
  const before = text.slice(Math.max(lineStart, cursor - 22), cursor);
  const after = text.slice(cursor, Math.min(lineEnd, cursor + 26));
  const head: TabView['head'] = [
    { text: `${source.file}${source.dirty ? ' *' : ''}`, style: 'title' },
    { text: `Line ${source.lineNumber} · column ${cursor - lineStart + 1}`, style: 'dim' },
    { text: `${before}▏${after}`, style: 'body' },
  ];
  if (source.message) head.push({ text: source.message, style: 'body' });
  if (source.editing) return {
    head,
    items: [
      { text: 'Done typing', act: () => { source.editing = false; } },
      { text: 'Space', act: () => source.insert(' ') },
      { text: 'New line', act: () => source.insert('\n') },
      { text: 'Backspace', act: () => source.backspace() },
      { text: 'Cursor left', act: () => source.move(-1) },
      { text: 'Cursor right', act: () => source.move(1) },
      ...[...KEYS].map(key => ({ text: key, act: () => source.insert(key) })),
    ],
  };
  return {
    head,
    items: [
      { text: 'Type', note: 'keyboard or wrist keys', act: () => { source.editing = true; } },
      { text: 'Previous line', act: () => source.line(-1) },
      { text: 'Next line', act: () => source.line(1) },
      { text: 'Start of line', act: () => { source.cursor = source.lineStart; } },
      { text: 'End of line', act: () => { source.cursor = source.lineEnd; } },
      ...(source.dirty ? [
        { text: 'Save source', act: () => { void source.save(); } },
        { text: 'Discard edits', act: () => source.discard() },
      ] : []),
      { text: 'Back to world builds', act: () => source.close() },
    ],
  };
}

export const development: Tab = {
  name: 'DEV',
  view(context) {
    const live = context.live;
    if (!live) return { head: [], items: [] };
    const { world, source, target } = live;
    if (source.file) return editor(source);
    const head: TabView['head'] = [
      { text: `World ${world.active?.id.slice(0, 8) ?? 'starting'}`, style: 'title' },
      { text: world.paused ? 'Auto apply paused' : 'Auto apply on', style: 'dim' },
    ];
    const pending = world.pendingRevision ?? (world.latest?.id !== world.active?.id ? world.latest?.id : null);
    if (pending) head.push({ text: `Pending ${pending.slice(0, 8)}`, style: 'body' });
    if (!world.diagnostic && world.timing) {
      const { buildMs, prepareMs, commitMs } = world.timing;
      head.push({ text: `Build ${Math.round(buildMs)} ms · Prepare ${Math.round(prepareMs)} ms · Swap ${commitMs.toFixed(1)} ms`, style: 'dim' });
    }
    for (const line of world.diagnostic.split('\n').filter(Boolean).slice(0, 2)) head.push({ text: line, style: 'body' });
    if (source.message) head.push({ text: source.message, style: 'body' });
    const items: TabView['items'] = [
      { text: world.paused ? 'Resume auto apply' : 'Pause auto apply', act: () => world.setPaused(!world.paused) },
    ];
    if (pending && world.latest) {
      const id = world.latest.id;
      items.push({ text: 'Apply latest build', act: () => { void world.loadRevision(id); } });
    }
    const previous = world.history.find(id => id !== world.active?.id && id !== world.latest?.id);
    if (previous) items.push({ text: 'Roll back world', note: previous.slice(0, 8), act: () => { void world.loadRevision(previous); } });
    if (source.paired) {
      if (target && source.files.includes(target.file)) items.push({ text: `Edit ${target.label}`, act: () => { void source.open(target.file); } });
      items.push({ text: 'New prop file', act: () => {
        let n = 1;
        while (source.files.includes(`props-${n}.world.ts`)) n++;
        source.create(`props-${n}.world.ts`);
      } });
      items.push({ group: 'World source' }, ...source.files.map(file => ({ text: file, act: () => { void source.open(file); } })));
    } else {
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
      items.push({ text: local ? 'Open world source' : `Pair source editor ${source.code}`, act: () => { void source.pair(); } });
      if (!local) items.push(
        { text: 'Clear pairing code', act: () => { source.code = ''; } },
        ...[...'0123456789'].map(digit => ({ text: digit, act: () => { if (source.code.length < 6) source.code += digit; } })),
      );
    }
    return { head, items };
  },
};
