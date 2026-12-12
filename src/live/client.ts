import type { Engine } from '../scene/engine';
import { LIVE_PROTOCOL, type LiveRevision, type LiveState } from './protocol';
import type { PreparedWorld } from './recipe';

const BASE = '/__r3/live';

function readEntry(revision: string, file: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const worker = new Worker(`${BASE}/asset/${revision}/${file}`, { type: 'module' });
  return new Promise((resolve, reject) => {
    function finish(error: unknown, value?: unknown) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    }
    function abort() { finish(signal.reason); }
    const timer = setTimeout(() => finish(new Error(`World script timed out: ${file}`)), 10_000);
    worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : null, data.value);
    worker.onerror = event => finish(new Error(event.message || `Could not load ${file}`));
    worker.onmessageerror = () => finish(new Error(`Invalid world script result: ${file}`));
    signal.addEventListener('abort', abort, { once: true });
    worker.postMessage(null);
  });
}

export class LiveWorld {
  readonly events = new EventSource(`${BASE}/events`);
  active: LiveRevision | null = null;
  latest: LiveRevision | null = null;
  history: string[] = [];
  paused = false;
  diagnostic = '';
  private buildError = '';
  private pending?: { abort: AbortController; prepared?: PreparedWorld; revision: LiveRevision };
  private work: Promise<void> = Promise.resolve();

  constructor(
    engine: Engine,
    private prepare: (entries: ReadonlyMap<string, unknown>, signal: AbortSignal) => Promise<PreparedWorld>,
    private status: (text: string) => void,
  ) {
    engine.beforeFrame(() => this.apply());
    this.events.onmessage = ({ data }) => {
      const state = JSON.parse(data) as LiveState;
      if (state.protocol !== LIVE_PROTOCOL) return this.show('World update protocol changed. Reopen r3 to use it.');
      const changed = state.revision?.id !== this.latest?.id;
      this.latest = state.revision;
      this.history = state.history;
      this.buildError = state.error ?? '';
      if (changed && this.latest && !this.paused) this.stage(this.latest);
      else this.show(this.buildError || (this.pending ? 'Preparing world update…' : ''));
    };
    this.events.onerror = () => this.show('Live compiler disconnected. Reconnecting…');
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    if (paused) { this.cancel(); this.show(this.buildError); }
    else if (this.latest) this.stage(this.latest);
  }

  async loadRevision(id: string) {
    try {
      const response = await fetch(`${BASE}/revision/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error('That world revision has expired');
      this.setPaused(true);
      this.stage(await response.json() as LiveRevision);
    } catch (error) { this.show((error as Error).message); }
  }

  private show(text: string) { this.diagnostic = text; this.status(text); }

  private cancel() {
    this.pending?.abort.abort();
    this.pending?.prepared?.discard();
    this.pending = undefined;
  }

  private stage(revision: LiveRevision) {
    this.cancel();
    if (revision.id === this.active?.id) { this.show(this.buildError); return; }
    const task = { abort: new AbortController(), prepared: undefined as PreparedWorld | undefined, revision };
    this.pending = task;
    this.show(this.buildError || 'Preparing world update…');
    this.work = this.work.then(async () => {
      const { signal } = task.abort;
      try {
        signal.throwIfAborted();
        const changes = new Map<string, unknown>();
        for (const [id, file] of Object.entries(revision.entries)) {
          if (file !== this.active?.entries[id]) changes.set(id, await readEntry(revision.id, file, signal));
        }
        for (const id of Object.keys(this.active?.entries ?? {})) {
          if (!Object.hasOwn(revision.entries, id)) changes.set(id, null);
        }
        const prepared = await this.prepare(changes, signal);
        if (signal.aborted) prepared.discard();
        else task.prepared = prepared;
      } catch (error) {
        if (signal.aborted) return;
        this.pending = undefined;
        this.show((error as Error).message);
      }
    });
  }

  private apply() {
    const task = this.pending;
    if (!task?.prepared) return;
    if (task.prepared.valid && !task.prepared.valid()) { this.stage(task.revision); return; }
    if (task.prepared.ready && !task.prepared.ready()) return;
    this.pending = undefined;
    task.prepared.commit();
    this.active = task.revision;
    this.show(this.buildError);
  }
}
