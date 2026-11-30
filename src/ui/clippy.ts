import type { R2Client } from '../net/client';
import { audio } from '../audio/audio';
import { ClippyModel } from '../scene/clippy';
import type { Engine } from '../scene/engine';
import { h } from './dom';

const FORTUNE_INTERVAL = 24_000;
const REPLY_INTERVAL = 3_000;
const R2AI_PROMPT = /^r2ai\s+[^\s-]/;
const R2AI_FINAL = /^r2ai(?:-sqq|\s+-sqq)(?:\s|$)/;
const READ_GRACE = 10_000;
const BUBBLE_FADE = 450;
const REPLY_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Enter', ' ', 'Tab']);
const FORTUNES = [
  'Every branch thinks it’s the main path.',
  'Follow the cross-references. They know a shortcut.',
  'A string can tell you where a function has been.',
  'If the city looks too big, start at the entry point.',
  'Even a short jump can change the whole story.',
  'Sometimes the smallest function leaves the biggest trail.',
];

type Source = 'fortune' | 'quiet' | 'json';
type Task = { id: number; state: string; output?: string; error?: string };
type Session = { client: R2Client; source: Promise<Source>; polling: boolean; seen: Set<number>; nextFortuneAt: number };
type Reply = { text: string; scrollTop: number; shown: boolean };

function plain(text: string) {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
}

function englishVoice(voices: SpeechSynthesisVoice[]) {
  let best: SpeechSynthesisVoice | undefined;
  let bestScore = -Infinity;
  for (const voice of voices) {
    if (!/^en(?:[-_]|$)/i.test(voice.lang)) continue;
    const profile = `${voice.name} ${voice.voiceURI}`;
    let score = voice.localService ? 20 : 0;
    if (/\b(?:natural|neural|premium)\b/i.test(profile)) score += 12;
    else if (/\benhanced\b/i.test(profile)) score += 8;
    if (/\b(?:Ava|Allison|Aria|Evan|Jenny|Samantha|Serena|Sonia)\b/i.test(voice.name)) score += 3;
    if (/^en[-_]US$/i.test(voice.lang)) score += 2;
    if (voice.default) score++;
    if (score <= bestScore) continue;
    best = voice;
    bestScore = score;
  }
  return best;
}

async function detect(client: R2Client): Promise<Source> {
  try {
    const plugins = await client.cmd('Lc~r2ai');
    if (!/^\s*r2ai(?=\s|$)/m.test(plain(plugins.text))) return 'fortune';
  } catch {
    return 'fortune';
  }
  try {
    const help = plain((await client.cmd('r2ai-s?')).text);
    if (!/\s-sqq?(?=\s|$)/.test(help) && /\s-sj(?=\s|$)/.test(help)) return 'json';
  } catch {
    // Try quiet polling on builds without async help.
  }
  return 'quiet';
}

export class Clippy {
  private el = h('div', { class: 'r2clippy', hidden: '' });
  private text = h('div', { class: 'r2clippy-text', role: 'status', 'aria-label': 'Clippy message' });
  private label = h('div', { class: 'r2clippy-label' });
  private previous = h('button', { type: 'button', 'aria-label': 'Previous reply', title: 'Previous reply' }, '‹');
  private next = h('button', { type: 'button', 'aria-label': 'Next reply', title: 'Next reply' }, '›');
  private count = h('span', { 'aria-live': 'polite' });
  private pager = h('div', { class: 'r2clippy-pager', role: 'group', 'aria-label': 'Reply history', hidden: '' }, this.previous, this.count, this.next);
  private readButton = h('button', { type: 'button', 'aria-label': 'Read aloud', title: 'Read aloud' }, '▷');
  private bubble = h('div', { class: 'r2clippy-bubble' }, h('div', { class: 'r2clippy-header' }, this.label,
    h('div', { class: 'r2clippy-actions' }, this.pager, this.readButton)), this.text);
  private speech = typeof SpeechSynthesisUtterance === 'function' ? window.speechSynthesis : undefined;
  private utterance: SpeechSynthesisUtterance | null = null;
  private reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private replies: Reply[] = [];
  private replyIndex = -1;
  private nextUnshown = 0;
  private showingReply = false;
  private model: ClippyModel | null = null;
  private session: Session | null = null;
  private summoned = false;
  private hoverBubble = false;
  private timer = 0;
  private expires = 0;
  private addressUntil = 0;
  private lastFortune = -1;

  constructor(private root: HTMLElement, private engine: Engine, private consoleOpen: () => boolean,
    private cameraInFlight: () => boolean) {
    this.el.append(this.bubble);
    this.previous.onclick = () => this.pageReply(-1);
    this.next.onclick = () => this.pageReply(1);
    this.readButton.hidden = !this.speech;
    this.speech?.getVoices();
    this.readButton.onclick = () => {
      this.keepBubbleOpen();
      if (this.utterance) this.stopSpeech();
      else this.speak(this.text.textContent ?? '');
    };
    this.bubble.addEventListener('pointerenter', () => { this.hoverBubble = true; });
    this.bubble.addEventListener('pointerleave', () => { this.hoverBubble = false; });
    this.el.addEventListener('pointermove', () => this.keepBubbleOpen());
    this.text.addEventListener('scroll', () => this.keepBubbleOpen());
    this.el.addEventListener('keydown', (e) => {
      if (!this.handlesKey(e)) return;
      this.keepBubbleOpen();
      e.stopPropagation();
      if (!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        this.pageReply(e.key === 'ArrowLeft' ? -1 : 1);
      }
    });
    root.append(this.el);
    const canvas = engine.renderer.domElement;
    let downX = 0;
    let downY = 0;
    canvas.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; });
    canvas.addEventListener('click', (e) => {
      if (e.button !== 0 || Math.hypot(e.clientX - downX, e.clientY - downY) > 5 || !this.summoned || !this.hasHistory) return;
      if (!this.model?.hit(e.clientX, e.clientY)) return;
      e.stopImmediatePropagation();
      this.openHistory();
    }, true);
    engine.renderDesktopOverlay = (dt, t) => this.frame(dt, t);
    engine.renderer.xr.addEventListener('sessionstart', () => {
      window.clearTimeout(this.timer);
      this.model?.hide();
      this.hideBubble();
      this.stopSpeech();
    });
    engine.renderer.xr.addEventListener('sessionend', () => this.schedule(0));
  }

  connect(client: R2Client | null, wasm = false) {
    this.session = client ? { client, source: wasm ? Promise.resolve('fortune') : detect(client), polling: false, seen: new Set(), nextFortuneAt: 0 } : null;
    if (client) {
      this.stopSpeech();
      this.replies = [];
      this.replyIndex = -1;
      this.nextUnshown = 0;
      this.showingReply = false;
      this.expires = 0;
      this.text.textContent = '';
      this.text.removeAttribute('tabindex');
      this.pager.hidden = true;
      this.el.hidden = true;
    }
    this.schedule(0);
  }

  handlesKey(e: KeyboardEvent) {
    return REPLY_KEYS.has(e.key) && e.target instanceof Node && this.el.contains(e.target);
  }

  get hasHistory() { return this.replies.length > 0; }

  openHistory() {
    if (!this.hasHistory) return;
    if (!this.summoned) this.toggle();
    this.saveReplyPosition();
    this.showReply(Math.max(0, this.replyIndex));
  }

  toggle() {
    this.summoned = !this.summoned;
    if (this.summoned) {
      this.model ??= new ClippyModel(this.root, this.engine);
      this.model.react('surprised', 1.4);
    } else {
      this.hideBubble();
      this.stopSpeech();
    }
    this.schedule(0);
  }

  async prepareCommand(client: R2Client, command: string) {
    const session = this.session;
    if (R2AI_PROMPT.test(command) && session?.client === client && await session.source !== 'fortune') {
      // With auto.yolo enabled, r2ai treats bare prompts as tool-using tasks.
      return `${command} @e:r2ai.auto.yolo=false`;
    }
    return command;
  }

  /** Mirror synchronous answers and final replies collected manually in the shell. */
  async commandReply(client: R2Client, command: string, output: string) {
    const session = this.session;
    if (!session || session.client !== client || !(R2AI_PROMPT.test(command) || R2AI_FINAL.test(command))) return;
    const reply = plain(output);
    if (!reply || /^\[async\]\s+task\s+\d+\s+queued\b/i.test(reply)) return;
    if (await session.source !== 'fortune' && this.session === session) this.addReplies([reply]);
  }

  private schedule(delay: number) {
    window.clearTimeout(this.timer);
    const session = this.session;
    if (!session || session.polling || !this.summoned || this.engine.presenting) return;
    this.timer = window.setTimeout(() => void this.poll(session), delay);
  }

  private async poll(session: Session) {
    session.polling = true;
    const source = await session.source;
    try {
      if (this.session !== session || !this.summoned || this.engine.presenting) return;
      if (source !== 'fortune') await this.pollReplies(session, source);
      if (performance.now() >= session.nextFortuneAt && this.idleForFortune(session)) await this.pollFortune(session);
    } finally {
      session.polling = false;
      if (this.session === session) this.schedule(REPLY_INTERVAL);
    }
  }

  private async pollReplies(session: Session, source: 'quiet' | 'json') {
    // Consume final replies once. JSON fallback retains tasks and deduplicates by ID.
    // r2ai status commands can service queued tools, so switch off auto approval for this call.
    const query = source === 'quiet'
      ? 'r2ai-sqq @e:r2ai.auto.yolo=false,r2ai.async.purge=true,scr.color=0'
      : 'r2ai-sj @e:r2ai.auto.yolo=false,r2ai.async.purge=false,scr.color=0';
    try {
      const result = await session.client.cmd(query);
      if (this.session !== session || result.err) return;
      const text = plain(result.text);
      if (!text) return;
      this.addReplies(source === 'quiet' ? [text] : this.readTasks(session, text));
    } catch {
      // A transient error should leave the next poll scheduled.
    }
  }

  private idleForFortune(session: Session) {
    return this.session === session && this.summoned && !this.consoleOpen() && !this.engine.presenting
      && this.nextUnshown >= this.replies.length && !this.utterance && performance.now() >= this.expires;
  }

  private async pollFortune(session: Session) {
    session.nextFortuneAt = performance.now() + FORTUNE_INTERVAL;
    let text = '';
    try {
      const result = await session.client.cmd('fo @e:cfg.fortunes.clippy=false,cfg.fortunes.tts=false');
      if (!result.err) text = plain(result.text).replace(/^--\s*/, '');
    } catch {
      // Use a built-in fortune if the backend cannot supply one.
    }
    if (this.idleForFortune(session)) this.fortune(text);
  }

  private readTasks(session: Session, text: string) {
    if (!text) return [];
    const tasks = (JSON.parse(text) as { tasks?: Task[] } | null)?.tasks;
    if (!Array.isArray(tasks)) return [];
    const seen = new Set<number>();
    const replies: string[] = [];
    let working = false;
    for (const task of tasks) {
      if (!Number.isInteger(task?.id)) continue;
      if (task.state === 'pending' || task.state === 'running') working = true;
      if (task.state !== 'complete' && task.state !== 'error') continue;
      seen.add(task.id);
      if (session.seen.has(task.id)) continue;
      const message = task.error || task.output;
      if (typeof message !== 'string') continue;
      const reply = plain(message);
      if (reply) replies.push(reply);
    }
    session.seen = seen;
    if (working && !replies.length) this.model?.react('thinking', REPLY_INTERVAL / 1000);
    return replies;
  }

  private fortune(text: string) {
    if (!text || text === 'No cookie is also a cookie') {
      const offset = 1 + Math.floor(Math.random() * (FORTUNES.length - 1));
      this.lastFortune = (this.lastFortune + offset) % FORTUNES.length;
      text = FORTUNES[this.lastFortune];
    }
    this.showingReply = false;
    this.label.textContent = 'r2clippy';
    this.pager.hidden = true;
    this.text.removeAttribute('tabindex');
    this.text.textContent = text;
    this.text.scrollTop = 0;
    this.expires = performance.now() + 12_000;
    this.speak(text);
    this.model?.react('curious', 2.8);
  }

  private addReplies(texts: string[]) {
    if (!texts.length) return;
    for (const text of texts) this.replies.push({ text, scrollTop: 0, shown: false });
    this.updatePager();
    this.model?.react('interested', 2.8);
  }

  private pageReply(step: number) {
    const index = this.replyIndex + step;
    if (index < 0 || index >= this.replies.length) return;
    this.saveReplyPosition();
    this.stopSpeech();
    this.showReply(index);
    this.text.focus({ preventScroll: true });
  }

  private showReply(index: number) {
    this.replyIndex = index;
    this.showingReply = true;
    const reply = this.replies[index];
    reply.shown = true;
    while (this.replies[this.nextUnshown]?.shown) this.nextUnshown++;
    this.label.textContent = 'r2clippy · r2ai';
    this.text.tabIndex = 0;
    this.text.textContent = reply.text;
    this.text.scrollTop = reply.scrollTop;
    this.expires = performance.now() + Math.min(30_000, 12_000 + reply.text.length * 14);
    this.updatePager();
  }

  private updatePager() {
    this.pager.hidden = !this.showingReply || this.replies.length < 2;
    this.count.textContent = `${this.replyIndex + 1} / ${this.replies.length}`;
    this.previous.disabled = this.replyIndex === 0;
    this.next.disabled = this.replyIndex === this.replies.length - 1;
  }

  private saveReplyPosition() {
    const reply = this.replies[this.replyIndex];
    if (!reply || this.el.hidden || !this.showingReply) return;
    reply.scrollTop = this.text.scrollTop;
  }

  private hideBubble() {
    this.saveReplyPosition();
    this.hoverBubble = false;
    this.el.hidden = true;
  }

  private keepBubbleOpen() {
    if (!this.el.hidden) this.expires = Math.max(this.expires, performance.now() + READ_GRACE);
  }

  private speechLabel(playing: boolean) {
    const label = playing ? 'Stop speaking' : 'Read aloud';
    this.readButton.textContent = playing ? '■' : '▷';
    this.readButton.title = label;
    this.readButton.setAttribute('aria-label', label);
  }

  private stopSpeech() {
    this.addressUntil = 0;
    if (!this.utterance) return;
    this.utterance = null;
    this.speech?.cancel();
    this.speechLabel(false);
  }

  private speak(text: string) {
    this.stopSpeech();
    if (!text || !this.summoned || this.engine.presenting) return;
    this.addressUntil = performance.now() + 2200;
    const speech = this.speech;
    if (!speech || audio.muted || audio.volume === 0) return;
    const chunks = text.replace(/\s+/g, ' ').trim().match(/.{1,220}(?:\s|$)|.{1,220}/gu) ?? [];
    if (!chunks.length) return;
    const voice = englishVoice(speech.getVoices());
    const play = (index: number) => {
      if (!chunks[index] || audio.muted || audio.volume === 0) {
        this.addressUntil = 0;
        this.speechLabel(false);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(chunks[index]);
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang ?? 'en-US';
      utterance.volume = audio.volume;
      utterance.pitch = 1;
      utterance.rate = 0.97;
      this.utterance = utterance;
      utterance.onend = () => {
        if (this.utterance !== utterance) return;
        this.utterance = null;
        play(index + 1);
      };
      utterance.onerror = () => {
        if (this.utterance !== utterance) return;
        this.utterance = null;
        this.speechLabel(false);
      };
      try {
        speech.speak(utterance);
      } catch {
        this.utterance = null;
        this.speechLabel(false);
      }
    };
    this.speechLabel(true);
    play(0);
  }

  private frame(dt: number, t: number) {
    if (!this.model) return;
    const muted = audio.muted || audio.volume === 0;
    if (muted && this.utterance) this.stopSpeech();
    if (this.readButton.disabled !== muted) this.readButton.disabled = muted;
    const reducedMotion = this.reducedMotion.matches;
    const reading = !this.el.hidden && (this.hoverBubble || this.el.contains(document.activeElement));
    const now = performance.now();
    const addressing = this.utterance !== null || now < this.addressUntil;
    const canShowBubble = !this.consoleOpen();
    const patrol = canShowBubble && this.el.hidden && !addressing && this.engine.idleSeconds > 1.2 && !this.cameraInFlight();
    const drawn = this.model.render(dt, t, { summoned: this.summoned, still: reducedMotion, reading, addressing, patrol });
    const { head, feet } = this.model;
    const available = drawn && this.summoned && canShowBubble && Math.abs(head.x) < 1 && Math.abs(head.y) < 1;
    if (available && this.nextUnshown < this.replies.length && (!this.showingReply || now >= this.expires)) {
      this.saveReplyPosition();
      this.showReply(this.nextUnshown);
      this.speak(this.replies[this.replyIndex].text);
    }
    const timeLeft = this.expires - now;
    const show = available && timeLeft > 0 && this.text.hasChildNodes();
    if (!show) {
      if (!this.el.hidden) this.hideBubble();
      return;
    }
    this.el.classList.toggle('fading', !reducedMotion && timeLeft < BUBBLE_FADE);
    if (this.el.hidden) {
      this.el.hidden = false;
      this.text.scrollTop = this.showingReply ? this.replies[this.replyIndex].scrollTop : 0;
    }
    const w = window.innerWidth;
    const h = window.innerHeight;
    const bubbleWidth = this.bubble.offsetWidth;
    const bubbleHeight = this.bubble.offsetHeight;
    const headY = (1 - head.y) * h / 2;
    // Leave extra clearance before returning above the head so idle bobbing can't flip the bubble.
    const below = headY < bubbleHeight + (this.el.classList.contains('below') ? 28 : 12);
    const x = ((below ? feet.x : head.x) + 1) * w / 2;
    const y = below ? Math.min((1 - feet.y) * h / 2, h - bubbleHeight - 12) : Math.min(headY, h - 12);
    const left = Math.max(12, Math.min(x - bubbleWidth / 2, w - bubbleWidth - 12));
    const tail = Math.max(12, Math.min(x - left, bubbleWidth - 12));
    this.el.classList.toggle('below', below);
    this.el.style.transform = `translate3d(${left.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    this.el.style.setProperty('--tail', `${tail.toFixed(1)}px`);
  }
}
