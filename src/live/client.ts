import type { Engine } from '../scene/engine';
import type { Model } from '../model';
import { LIVE_PROTOCOL, type LiveRevision, type LiveState } from './protocol';
import type { PreparedWorld, WorldAnalysis } from './recipe';

const BASE = '/__r3/live';
const STARTUP: LiveRevision = { id: '', entries: {}, buildMs: 0 };

interface UpdateTiming {
  id: string;
  buildMs: number;
  prepareMs: number;
  waitMs: number;
  commitMs: number;
}

function readEntry(revision: string, file: string, signal: AbortSignal, analysis: () => WorldAnalysis): Promise<{ value: unknown; contextual: boolean }> {
  signal.throwIfAborted();
  const worker = new Worker(`${BASE}/asset/${revision}/${file}`, { type: 'module' });
  return new Promise((resolve, reject) => {
    let contextual = false;
    function finish(error: unknown, value?: unknown) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.terminate();
      if (error) reject(error);
      else resolve({ value, contextual });
    }
    function abort() { finish(signal.reason); }
    const timer = setTimeout(() => finish(new Error(`World script timed out: ${file}`)), 10_000);
    worker.onmessage = ({ data }) => {
      if (data.analysis === true && !contextual) {
        contextual = true;
        try { worker.postMessage(analysis()); }
        catch (error) { finish(error); }
        return;
      }
      finish(data.error ? new Error(data.error) : null, data.value);
    };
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
  timing: UpdateTiming | null = null;
  private buildError = '';
  private notice = '';
  private pending?: { abort: AbortController; prepared?: PreparedWorld; revision: LiveRevision; started: number; preparedAt: number; refresh: boolean; contextual: Set<string>; model: Model | null; recovery?: string };
  private contextual = new Set<string>();
  private contextModel: Model | null = null;
  private work: Promise<void> = Promise.resolve();
  private revisionRequest = 0;
  private frameIntervals = new Float32Array(180);
  private frameCount = 0;
  private lastFrame = 0;

  get pendingRevision() { return this.pending?.revision.id ?? null; }

  get frameP95() {
    const n = Math.min(this.frameIntervals.length, this.frameCount);
    if (!n) return null;
    const sorted = this.frameIntervals.slice(0, n).sort();
    return sorted[Math.ceil(n * 0.95) - 1];
  }

  constructor(
    private engine: Engine,
    private prepare: (entries: ReadonlyMap<string, unknown>, signal: AbortSignal) => Promise<PreparedWorld>,
    private status: (text: string) => void,
    private analysis: () => Model | null,
  ) {
    engine.beforeFrame(() => {
      const now = performance.now();
      if (engine.presenting && this.lastFrame) this.frameIntervals[this.frameCount++ % this.frameIntervals.length] = now - this.lastFrame;
      this.lastFrame = engine.presenting ? now : 0;
      this.apply();
    });
    this.events.onmessage = ({ data }) => {
      const state = JSON.parse(data) as LiveState;
      if (state.protocol !== LIVE_PROTOCOL) return this.show('World update protocol changed. Reopen r3 to use it.');
      const changed = state.revision?.id !== this.latest?.id;
      this.latest = state.revision;
      this.history = state.history;
      this.buildError = state.error ?? '';
      this.notice = state.notice ?? '';
      if (changed && this.latest && !this.paused) this.stage(this.latest);
      else this.show(this.buildError || (this.pending ? 'Preparing world update…' : this.notice));
    };
    this.events.onerror = () => this.show('Live compiler disconnected. Reconnecting…');
  }

  refreshAnalysis() {
    const revision = this.pending?.revision ?? (this.paused ? this.active : this.latest ?? this.active);
    if (revision && (this.contextual.size || revision.id !== this.active?.id)) {
      this.stage(revision, this.contextual.size > 0, this.pending?.recovery);
    }
  }

  setPaused(paused: boolean) {
    this.revisionRequest++;
    this.paused = paused;
    if (paused) { this.cancel(); this.show(this.buildError || this.notice); }
    else if (this.latest) this.stage(this.latest);
  }

  async loadRevision(id: string) {
    const request = ++this.revisionRequest;
    try {
      const response = await fetch(`${BASE}/revision/${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error('That world revision has expired');
      const revision = await response.json() as LiveRevision;
      if (request === this.revisionRequest) {
        this.setPaused(true);
        this.stage(revision);
      }
    } catch (error) { if (request === this.revisionRequest) this.show((error as Error).message); }
  }

  private show(text: string) {
    if (this.diagnostic === text) return;
    this.diagnostic = text;
    this.status(text);
  }

  private cancel() {
    this.pending?.abort.abort();
    this.pending?.prepared?.discard();
    this.pending = undefined;
  }

  private stage(revision: LiveRevision, refresh = false, recovery?: string) {
    this.cancel();
    if (!refresh && revision.id === this.active?.id) { this.show(this.buildError || this.notice); return; }
    const task = { abort: new AbortController(), prepared: undefined as PreparedWorld | undefined, revision, started: performance.now(), preparedAt: 0, refresh, contextual: new Set(this.contextual), model: null as Model | null, recovery };
    this.pending = task;
    this.show(recovery ? 'Restoring the previous world…' : this.buildError || 'Preparing world update…');
    this.work = this.work.then(async () => {
      const { signal } = task.abort;
      try {
        signal.throwIfAborted();
        const model = task.model = this.analysis();
        const refreshContext = refresh || model !== this.contextModel;
        let snapshot: WorldAnalysis | undefined;
        const getAnalysis = () => snapshot ??= {
          binary: model?.info.path ?? null,
          functions: (model?.fns ?? []).slice(0, 20_000).map(({ addr, name, size, nbbs, cc }) => ({ addr, name, size, nbbs, cc })),
          truncated: (model?.fns.length ?? 0) > 20_000,
        };
        const changes = new Map<string, unknown>();
        for (const [id, file] of Object.entries(revision.entries)) {
          if (file === this.active?.entries[id] && !(refreshContext && this.contextual.has(id))) continue;
          const entry = await readEntry(revision.id, file, signal, getAnalysis);
          changes.set(id, entry.value);
          if (entry.contextual) task.contextual.add(id);
          else task.contextual.delete(id);
        }
        for (const id of Object.keys(this.active?.entries ?? {})) {
          if (!Object.hasOwn(revision.entries, id)) {
            changes.set(id, null);
            task.contextual.delete(id);
          }
        }
        const prepared = await this.prepare(changes, signal);
        if (signal.aborted) prepared.discard();
        else {
          task.prepared = {
            ...prepared,
            valid: () => (!task.contextual.size || this.analysis() === model) && prepared.valid?.() !== false,
          };
          task.preparedAt = performance.now();
        }
      } catch (error) {
        if (signal.aborted) return;
        this.pending = undefined;
        this.show(recovery ? `World recovery failed. ${(error as Error).message}` : (error as Error).message);
      }
    });
  }

  private apply() {
    const task = this.pending;
    if (!task?.prepared) return;
    if (task.prepared.valid && !task.prepared.valid()) { this.stage(task.revision, task.refresh, task.recovery); return; }
    if (task.prepared.ready && !task.prepared.ready()) { this.show(this.buildError || 'World edit waiting for movement to finish…'); return; }
    this.pending = undefined;
    const start = performance.now();
    const previous = this.active;
    this.active = task.revision.id ? task.revision : null;
    this.contextual = task.contextual;
    this.contextModel = task.model;
    const recover = (error: string) => {
      if (task.recovery || task.revision.id === previous?.id) this.show(error);
      else this.stage(previous ?? STARTUP, false, error);
    };
    try { task.prepared.commit(); }
    catch (failure) { recover(String(failure)); return; }
    this.timing = {
      id: task.revision.id, buildMs: task.revision.buildMs, prepareMs: task.preparedAt - task.started,
      waitMs: start - task.preparedAt, commitMs: performance.now() - start,
    };
    this.engine.checkNextDraw(error => {
      if (error) recover(error);
      else this.show(task.recovery ? `Restored the previous world. ${task.recovery}` : this.buildError || this.notice);
    });
  }
}
