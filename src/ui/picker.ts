import { listDir, type DirEntry, type Listing } from '../net/socket';
import { humanSize } from '../types';
import { audio } from '../audio/audio';
import { corners, h } from './dom';

/** One host directory and selection shared by the browser and WristOS. */
export class FilePicker {
  listing: Listing | null = null;
  entries: DirEntry[] = [];
  filter = '';
  bins = true;
  message = '';
  loading = false;
  onChange?: () => void;
  private request = 0;

  constructor(readonly home: string, private readonly choose: (path: string) => void) {}

  setFilter(text: string) {
    this.filter = text;
    const f = text.toLowerCase();
    this.entries = this.loading || !this.listing ? [] : this.listing.entries.filter(e =>
      e.type !== 'other' && (!this.bins || e.type === 'dir' || e.format) && (!f || e.name.toLowerCase().includes(f)));
    this.onChange?.();
  }

  toggleBins() {
    this.bins = !this.bins;
    this.setFilter(this.filter);
  }

  activate(e: DirEntry) {
    if (this.loading) return;
    if (e.type === 'dir') {
      audio.blip(520, 0.05, 'triangle', 0.04);
      void this.load(e.path);
    } else this.choose(e.path);
  }

  async load(path: string, typed = false) {
    if (!path) return;
    const request = ++this.request;
    this.loading = true;
    this.message = `Loading ${path}…`;
    this.entries = [];
    this.onChange?.();
    let listing: Listing;
    try {
      listing = await listDir(path);
    } catch (err) {
      if (request !== this.request) return;
      this.loading = false;
      if (typed) return this.choose(path); // The server validates typed file paths.
      audio.error();
      this.message = `✖ ${(err as Error).message}`;
      this.setFilter(this.filter);
      return;
    }
    if (request !== this.request) return;
    this.loading = false;
    this.listing = listing;
    this.message = '';
    this.setFilter('');
  }
}

/** Mount the desktop controls only while the browser owns the display. */
export function showPicker(root: HTMLElement, picker: FilePicker, version: string) {
  const el = corners(h('div', { class: 'panel picker' }));
  const pathIn = h('input', { spellcheck: 'false', placeholder: '/path/to/binary' });
  const filterIn = h('input', { spellcheck: 'false', placeholder: 'filter…', style: 'flex: 0 0 180px' });
  const go = h('button', { class: 'btn' }, 'open');
  const list = h('div', { class: 'list' });
  const status = h('span', {}, '');
  const chips = h('div', { class: 'chips' });
  const onlyBins = h('span', { class: 'chip toggle on' }, '◉ binaries only');
  const places = ['/usr/bin', '/usr/sbin', '/usr/lib', '/usr/local/bin', '/bin', picker.home, '/opt'];
  for (const p of [...new Set(places)]) {
    const c = h('span', { class: 'chip' }, p);
    c.onclick = () => picker.load(p);
    chips.append(c);
  }
  chips.append(onlyBins);
  el.append(
    h('header', {}, h('h2', {}, 'SELECT TARGET'), h('span', { class: 'r2v' }, `● ${version}`)),
    h('div', { class: 'pathrow' }, pathIn, filterIn, go),
    chips,
    list,
    h('footer', {}, status, h('span', {}, h('b', {}, '↑↓'), ' move  ', h('b', {}, '⏎'), ' open  ', h('b', {}, '⌫'), ' up  ', h('b', {}, 'type'), ' filter')),
  );
  root.append(el);

  let rows: { e: DirEntry; el: HTMLElement }[] = [];
  let sel = 0;
  let previous: Listing | null = null;

  const render = () => {
    const { listing, bins, filter, message } = picker;
    status.textContent = message;
    if (picker.loading) {
      list.replaceChildren();
      rows = [];
      return;
    }
    if (!listing) return;
    if (listing !== previous) {
      previous = listing;
      pathIn.value = listing.path;
      for (const c of chips.querySelectorAll('.chip:not(.toggle)')) c.classList.toggle('on', c.textContent === listing.path);
      list.scrollTop = 0;
    }
    onlyBins.classList.toggle('on', bins);
    onlyBins.textContent = bins ? '◉ binaries only' : '○ all files';
    filterIn.value = filter;
    list.replaceChildren();
    rows = [];
    const items = picker.entries.slice(0, 1500);
    if (listing.parent) items.unshift({ name: '..', path: listing.parent, type: 'dir', size: 0, exec: false, format: null });
    const frag = document.createDocumentFragment();
    for (const e of items) {
      const isBin = !!e.format;
      const r = h(
        'div',
        { class: `row ${e.type === 'dir' ? 'dir' : isBin ? 'bin' : 'dim'}` },
        h('span', { class: 'ic' }, e.type === 'dir' ? '▸' : isBin ? '◆' : '·'),
        h('span', { class: 'nm' }, e.name, e.link ? h('span', { class: 'lnk' }, `→ ${e.link}`) : null),
        e.format ? h('span', { class: 'fmt' }, e.format.toUpperCase()) : h('span', {}),
        h('span', { class: 'sz' }, e.type === 'dir' ? '' : humanSize(e.size)),
      );
      const idx = rows.length;
      r.onmouseenter = () => setSel(idx, false);
      r.onclick = () => picker.activate(e);
      rows.push({ e, el: r });
      frag.append(r);
    }
    list.append(frag);
    setSel(listing.parent && rows.length > 1 ? 1 : 0, true);
    const nb = listing.entries.filter((e) => e.format).length;
    status.textContent = message || `${listing.entries.length} entries · ${nb} binaries${listing.truncated ? ' · truncated' : ''}`;
  };

  const setSel = (i: number, scroll: boolean) => {
    rows[sel]?.el.classList.remove('sel');
    sel = Math.max(0, Math.min(rows.length - 1, i));
    const r = rows[sel];
    if (!r) return;
    r.el.classList.add('sel');
    if (scroll) r.el.scrollIntoView({ block: 'nearest' });
  };

  const openTyped = () => picker.load(pathIn.value.trim(), true);
  onlyBins.onclick = () => picker.toggleBins();
  go.onclick = openTyped;
  filterIn.oninput = () => picker.setFilter(filterIn.value);

  const onKey = (e: KeyboardEvent) => {
    const inPath = document.activeElement === pathIn;
    if (inPath) {
      if (e.key === 'Enter') {
        e.preventDefault();
        openTyped();
      }
      return;
    }
    if (e.key === 'ArrowDown') setSel(sel + 1, true);
    else if (e.key === 'ArrowUp') setSel(sel - 1, true);
    else if (e.key === 'PageDown') setSel(sel + 15, true);
    else if (e.key === 'PageUp') setSel(sel - 15, true);
    else if (e.key === 'Enter') {
      const r = rows[sel];
      if (r) picker.activate(r.e);
    } else if (e.key === 'Backspace' && !filterIn.value && picker.listing?.parent) {
      e.preventDefault();
      picker.load(picker.listing.parent);
      return;
    } else if (e.key === 'Escape') {
      picker.setFilter('');
      return;
    } else {
      if (document.activeElement !== filterIn && e.key.length === 1 && !e.ctrlKey && !e.metaKey) filterIn.focus();
      audio.key();
      return;
    }
    e.preventDefault();
    audio.key();
  };
  window.addEventListener('keydown', onKey, true);

  picker.onChange = render;
  render();
  return (animate = false) => {
    picker.onChange = undefined;
    window.removeEventListener('keydown', onKey, true);
    if (!animate) return el.remove();
    el.classList.add('out');
    setTimeout(() => el.remove(), 800);
  };
}
