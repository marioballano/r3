import { humanSize } from '../../types';
import type { FilePicker } from '../../ui/picker';
import type { Item, Tab, TabView } from './tabs';
import type { KeyboardState } from './terminalKeyboard';

/** The wrist keyboard edits either the live name filter or a host path. */
export class WristFiles {
  editing: 'filter' | 'path' | null = null;
  private path = '';
  private shifted = false;
  private mode: KeyboardState['mode'] = 'text';
  private entries?: FilePicker['entries'];
  private items: Item[] = [];

  constructor(private readonly picker: FilePicker) {}

  get keyboardState(): KeyboardState {
    return { shifted: this.shifted, mode: this.mode, busy: false, field: this.editing ?? undefined };
  }

  private get text() { return this.editing === 'path' ? this.path : this.picker.filter; }

  private replace(text: string) {
    if (this.editing === 'path') this.path = text;
    else this.picker.setFilter(text);
  }

  insert(text: string) {
    this.replace(this.text + text.replace(/[\r\n\t]/g, ' '));
  }

  key(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false;
    if (e.key === 'Enter') { if (!e.repeat) this.press('run'); }
    else if (e.key === 'Escape') this.editing = null;
    else if (e.key === 'Backspace') this.press('erase');
    else if (e.key.length === 1) this.insert(e.key);
    else return false;
    return true;
  }

  press(id: string) {
    const p = this.picker;
    if (id.startsWith('char:')) {
      this.insert(id.slice(5));
      this.shifted = false;
      return;
    }
    switch (id) {
      case 'up': case 'home': case 'bin': {
        this.editing = null;
        const path = id === 'up' ? p.listing?.parent : id === 'home' ? p.home : '/usr/bin';
        if (path) void p.load(path);
        break;
      }
      case 'bins': p.toggleBins(); break;
      case 'filter': this.editing = 'filter'; break;
      case 'path':
        this.path = (p.listing?.path ?? '').replace(/\/$/, '') + '/';
        this.editing = 'path';
        break;
      case 'clear': this.replace(''); break;
      case 'run':
        if (this.editing === 'path') void p.load(this.path.trim(), true);
        this.editing = null;
        break;
      case 'done': this.editing = null; break;
      case 'space': this.insert(' '); break;
      case 'erase': this.replace(this.text.slice(0, -1)); break;
      case 'shift': this.shifted = !this.shifted; break;
      case 'text': case 'symbols': case 'hex':
        this.mode = id;
        this.shifted = false;
        break;
    }
  }

  view(adding: boolean): TabView {
    const p = this.picker;
    // A large directory can have thousands of entries. Reuse its rows between headset frames.
    if (this.entries !== p.entries) {
      this.entries = p.entries;
      this.items = p.entries.map(e => ({
        text: e.name,
        note: e.type === 'dir' ? '▸ folder' : [e.format?.toUpperCase(), humanSize(e.size)].filter(Boolean).join(' '),
        act: () => { this.editing = null; p.activate(e); },
      }));
    }
    const n = this.items.length;
    const count = n ? `${n} ${n === 1 ? 'entry' : 'entries'}` : 'No matching files';
    const status = p.message || count + (p.listing?.truncated ? ' · truncated' : '');
    return {
      head: [
        { text: p.listing?.path ?? 'Select a binary', style: 'title' },
        { text: `${adding ? 'ADD FILE' : 'SELECT TARGET'} · ${status}`, style: 'dim' },
        { text: '', style: 'actions', keys: [
          { text: 'Up', hit: p.listing?.parent ? 'file:up' : undefined },
          { text: 'Home', hit: 'file:home' },
          adding ? { text: 'Back to cities', hit: 'file:cancel' } : { text: '/usr/bin', hit: 'file:bin' },
          { text: p.bins ? 'Binaries only' : 'All files', hit: 'file:bins', active: p.bins },
          { text: this.editing === 'path' ? 'Cancel' : this.editing ? 'Done' : 'Filter / path', hit: this.editing ? 'file:done' : 'file:filter' },
        ] },
        { text: `${this.editing === 'path' ? 'Path' : 'Filter'}  ${this.text.slice(-52)}${this.editing ? '▏' : ''}`, style: 'prompt' },
      ],
      items: this.items,
    };
  }
}

export const files: Tab = {
  name: 'FILES',
  view(c) {
    if (c.files) return c.files.view(c.ready);
    const { current, open, message, busy } = c.app.cities();
    if (!c.ready || busy || !current) {
      return { head: [{ text: message || 'Loading…', style: 'title' }], items: [] };
    }
    return {
      head: [
        { text: current.path, style: 'title' },
        { text: message || 'Add a file or select an open city to switch', style: 'dim' },
      ],
      items: [
        { text: 'Add file', act: () => c.app.pick() },
        { text: 'Close current file', act: () => c.app.changeCity('close') },
        { group: 'Open cities' },
        ...open.map(city => {
          const active = city.fd === current.fd && city.path === current.path;
          return {
            text: city.path, note: active ? 'CURRENT' : `fd ${city.fd}`,
            act: () => { if (!active) c.app.changeCity(city); },
          };
        }),
      ],
    };
  },
};
