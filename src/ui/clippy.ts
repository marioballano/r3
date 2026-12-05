import type { R2Client } from '../net/client';
import { audio } from '../audio/audio';
import { CLIPPY_TOOLS, runClippyTool, type ClippyHost } from './clippy-tools';
import { ClippyModel, type Face } from '../scene/clippy';
import type { Engine } from '../scene/engine';
import { h } from './dom';
import type { Shell } from './terminal';

const FORTUNE_INTERVAL = 24_000;
const REPLY_INTERVAL = 1_000;
const R2AI_PROMPT = /^r2ai\s+(?:-a\s+)?[^\s-]/;
const QUEUED = /^\[async\]\s+task\s+(\d+)\s+queued\b/i;
const TASK_LIST = 'r2ai -sj @e:r2ai.async.purge=false,r2ai.auto.yolo=false,scr.color=0';
/** every Clippy question: async, r2cmd plus the r3 tools, each r2cmd waiting for r3's approval */
const ASK_SETTINGS = 'r2ai.async=true,r2ai.async.purge=false,r2ai.async.r2cmd=true,r2ai.auto.yolo=false,r2ai.auto.query=false';
/** the r2 command line is cut at about 4 KB: longer values go through data aliases */
const LINE_MAX = 3000;
/** r2cmd calls Clippy declines: they would quit or take over the r3 session, as in the 3D shell */
const BLOCKED_R2 = /^(q|V|!|=!|#!)/;
const ACTION_TOOLS = new Set(['navigate', 'open_view', 'history', 'start_tour']);
const PREFACE = 'You are r2clippy, the assistant inside r3, a 3D radare2 frontend that shows the loaded binary as a city. '
  + 'The user is looking at r3 while asking. Use the r3 tools for exact facts about the loaded binary and the view, '
  + 'and to move or change the view when asked. Use r2cmd for anything else radare2 can tell, such as disassembly or decompilation. '
  + 'Never guess numbers or addresses, read them from a tool. Keep answers short, they appear in a speech bubble and may be read aloud. '
  + 'Answer in the language the user writes in.';
const AI_UNAVAILABLE = 'Ask Clippy needs a native radare2 session with r2ai loaded.';
const NOTICE_TIME = 7_000;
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

type Source = 'fortune' | 'sync' | 'async';
type Task = {
  id: number; state: string; response?: string; output?: string; error?: string;
  pending_tool?: string; pending_tool_args?: string; pending_tool_sequence?: number;
};
/** what a Clippy task did, to follow r2's seek when the model moved it with r2cmd */
type TaskTrace = { r2: boolean; navigated: boolean };
type Session = {
  client: R2Client; source: Promise<Source>; polling: boolean;
  /** `source` once it has resolved */
  kind: Source | null; seen: Set<number>; working: boolean; nextFortuneAt: number;
  /** the r3 tools registered with r2ai for this r2 session */
  tools: Promise<void> | null;
  /** tool calls already answered, as task:sequence */
  answered: Set<string>;
  traces: Map<number, TaskTrace>;
  steps: string[];
  /** the last task of the conversation: the next question continues it with -sc */
  conversation: number | null;
};
type Reply = { text: string; scrollTop: number; shown: boolean };
type Recognition = {
  lang: string;
  interimResults?: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: { results: SpeechRecognitionResultList }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionConstructor = new () => Recognition;

/** What the headset shows of Clippy and how it drives him (src/xr/clippy.ts and the CLIPPY wrist tab). */
export interface ClippyVR {
  readonly isSummoned: boolean;
  readonly isListening: boolean;
  /** speaking, or just about to */
  readonly addressing: boolean;
  /** the face to pull until `until` (engine time) */
  readonly reaction: { face: Face; until: number } | null;
  readonly inConversation: boolean;
  readonly voiceOn: boolean;
  /** replies so far, oldest first */
  readonly replyTexts: string[];
  /** one line for the wrist: what Clippy is doing */
  status(): string;
  /** one line for the wrist: the browser's voices and how the last attempt to speak went */
  speechStatus(): string;
  /** say a test line (summons him) */
  testVoice(): void;
  toggle(): void;
  /** start listening; while listening, stop and send what was heard */
  talk(): void;
  newConversation(): void;
  setVoiceEnabled(enabled: boolean): void;
  openReply(index: number): void;
  /** per frame: the bubble to show over his head, if any (also brings up the next reply and reads it out) */
  vrFrame(): { label: string; text: string; listening: boolean } | null;
  /** keep the bubble up at least `ms` more */
  holdBubble(ms: number): void;
}

function speechRecognitionConstructor() {
  const browser = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  if (window.isSecureContext) return browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
}

function plain(text: string) {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
}

function promptJSON(fields: Record<string, unknown>) {
  // Keep radare2 operators inside JSON escapes until the model reads the text.
  return JSON.stringify(fields).replace(/[@;~$#|`'<>!&()*]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Run `before + payload + after`; a payload too long for one r2 line is rebuilt from data aliases. */
async function longCommand(client: R2Client, before: string, payload: string, after = '') {
  if (before.length + payload.length + after.length <= LINE_MAX) return client.cmd(before + payload + after);
  const chunks = payload.match(/[^]{1,2800}/g) ?? [];
  const names = chunks.map((_, i) => `$r3clippy${i}`);
  try {
    for (let i = 0; i < chunks.length; i++) await client.cmd(`${names[i]}=$${chunks[i]}`);
    return await client.cmd(before + names.map((n) => `\`${n}\``).join('') + after);
  } finally {
    for (const name of names) await client.cmd(`${name}=`).catch(() => {});
  }
}

/** A short line for the bubble while Clippy works. */
function stepLabel(task: Task) {
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(task.pending_tool_args || '{}'); } catch { /* shown without arguments */ }
  if (task.pending_tool === 'r2cmd') return `r2 › ${String(args.command ?? '').trim()}`;
  const shown = Object.values(args).filter((v) => typeof v === 'string' || typeof v === 'number').join(' · ');
  return `${task.pending_tool?.replace(/_/g, ' ')}${shown ? ` › ${shown}` : ''}`;
}

/** frequent words that give away the language of a reply */
const STOPWORDS: Record<string, string[]> = {
  en: ['the', 'and', 'is', 'it', 'of', 'to', 'in', 'this', 'that', 'you', 'with', 'function', 'calls'],
  es: ['el', 'la', 'de', 'que', 'y', 'en', 'los', 'las', 'es', 'una', 'por', 'con', 'función', 'llama'],
  fr: ['le', 'la', 'les', 'de', 'et', 'est', 'une', 'des', 'pour', 'dans', 'fonction', 'appelle'],
  de: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'mit', 'ein', 'eine', 'den', 'funktion', 'ruft'],
  it: ['il', 'di', 'che', 'e', 'la', 'per', 'una', 'sono', 'non', 'della', 'funzione', 'chiama'],
  pt: ['o', 'de', 'que', 'e', 'do', 'da', 'em', 'um', 'uma', 'não', 'função', 'chama'],
};

/** Best guess of a text's language (a primary tag such as 'es'); the browser's when unclear. */
function textLanguage(text: string) {
  const browser = (navigator.language || 'en').split(/[-_]/)[0].toLowerCase();
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  let best = browser;
  let bestScore = 1;
  for (const [lang, list] of Object.entries(STOPWORDS)) {
    const set = new Set(list);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0) + (lang === browser ? 0.5 : 0);
    if (score > bestScore) {
      best = lang;
      bestScore = score;
    }
  }
  return best;
}

/** the best local, natural-sounding voice for a language (English prefers en-US, others the browser's region) */
function voiceFor(voices: SpeechSynthesisVoice[], lang: string) {
  const primary = new RegExp(`^${lang}(?:[-_]|$)`, 'i');
  const region = lang === 'en' ? 'en-US' : navigator.language.toLowerCase().startsWith(lang) ? navigator.language : '';
  let best: SpeechSynthesisVoice | undefined;
  let bestScore = -Infinity;
  for (const voice of voices) {
    if (!primary.test(voice.lang)) continue;
    const profile = `${voice.name} ${voice.voiceURI}`;
    let score = voice.localService ? 20 : 0;
    if (/\b(?:natural|neural|premium)\b/i.test(profile)) score += 12;
    else if (/\benhanced\b/i.test(profile)) score += 8;
    if (/\b(?:Ava|Allison|Aria|Evan|Jenny|Samantha|Serena|Sonia)\b/i.test(voice.name)) score += 3;
    if (region && voice.lang.replace('_', '-').toLowerCase() === region.toLowerCase()) score += 2;
    if (voice.default) score++;
    if (score <= bestScore) continue;
    best = voice;
    bestScore = score;
  }
  return best;
}

/** text for r3's server voice, in pieces of a sentence or two (at most 900 characters, the server's limit is 1000) */
function serverSpeechParts(text: string) {
  const parts: string[] = [];
  let part = '';
  for (let sentence of text.split(/(?<=[.!?…])\s+/)) {
    while (sentence.length > 900) {
      const cut = sentence.lastIndexOf(' ', 900);
      parts.push(sentence.slice(0, cut > 0 ? cut : 900));
      sentence = sentence.slice(cut > 0 ? cut + 1 : 900);
    }
    // the first piece is short, so the voice starts soon; the rest can be longer
    if (part && part.length + sentence.length + 1 > (parts.length ? 360 : 160)) {
      parts.push(part);
      part = '';
    }
    part = part ? `${part} ${sentence}` : sentence;
  }
  if (part) parts.push(part);
  return parts;
}

async function listTasks(client: R2Client) {
  const result = await client.query<{ tasks: Task[] }>(TASK_LIST).catch(() => null);
  return Array.isArray(result?.tasks) ? result.tasks : null;
}

async function detect(client: R2Client): Promise<Source> {
  const plugins = await client.cmd('Lc~^r2ai').catch(() => null);
  if (!/^r2ai(?:\s|$)/.test(plain(plugins?.text ?? ''))) return 'fortune';
  return await listTasks(client) ? 'async' : 'sync';
}

export class Clippy implements ClippyVR {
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
  private prompt = h('input', { type: 'text', 'aria-label': 'Question for Clippy', placeholder: 'Ask a question…', autocomplete: 'off' });
  private listen = h('button', { type: 'button' }, 'Listen');
  private autoSend = h('input', { type: 'checkbox', checked: '' });
  private autoSendLabel = h('label', { class: 'r2clippy-auto-send' }, this.autoSend, 'Send after dictation');
  private send = h('button', { type: 'submit' }, 'Send');
  private cancel = h('button', { type: 'button' }, 'Cancel');
  private promptStatus = h('div', { role: 'status' });
  private promptForm = h('form', { class: 'r2clippy-prompt', id: 'clippy-prompt', 'aria-label': 'Ask Clippy', hidden: '' },
    this.prompt, h('div', { class: 'r2clippy-prompt-actions' }, this.listen, this.send, this.cancel), this.autoSendLabel, this.promptStatus);
  private readonly speechRecognition = speechRecognitionConstructor();
  private voiceEnabled = true;
  private recognition: Recognition | null = null;
  private sending: Session | null = null;
  private speech = typeof SpeechSynthesisUtterance === 'function' ? window.speechSynthesis : undefined;
  private utterance: SpeechSynthesisUtterance | null = null;
  /** bumped by every stopSpeech(): callbacks of an older run do nothing */
  private speechRun = 0;
  /** voices that failed to speak in this page */
  private brokenVoices = new Set<string>();
  /** r3's server voice playing (browsers without speech synthesis) */
  private playback: { stop(): void } | null = null;
  /** how the last attempt to speak went, for the wrist */
  private lastSpeech = 'not tried yet';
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
  private face: { face: Face; until: number } | null = null;
  /** headset push-to-talk: the recognizer, what it heard so far, and the question waiting for its reply */
  private vrRecognition: Recognition | null = null;
  private vrHeard = '';
  private vrQuestion = '';

  constructor(private root: HTMLElement, private engine: Engine, private askButton: HTMLButtonElement,
    private voiceControl: HTMLButtonElement, private shell: Shell, private cameraInFlight: () => boolean,
    private host: ClippyHost, private onR2Moved: (client: R2Client) => void) {
    this.el.append(this.bubble);
    this.previous.onclick = () => this.pageReply(-1);
    this.next.onclick = () => this.pageReply(1);
    this.speech?.getVoices();
    this.readButton.onclick = () => {
      this.keepBubbleOpen();
      if (this.speaking) this.stopSpeech();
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
    this.askButton.onclick = () => this.ask();
    this.askButton.onkeydown = (e) => { if (REPLY_KEYS.has(e.key)) e.stopPropagation(); };
    this.voiceControl.setAttribute('aria-pressed', String(this.voiceEnabled));
    this.voiceControl.onclick = () => this.setVoiceEnabled(!this.voiceEnabled);
    this.listen.hidden = !this.speechRecognition;
    this.autoSendLabel.hidden = !this.speechRecognition;
    this.listen.onclick = () => {
      if (this.recognition) {
        this.promptStatus.textContent = 'Finishing transcription…';
        this.recognition.stop();
      } else {
        this.startListening();
      }
    };
    this.cancel.onclick = () => this.closePrompt();
    this.prompt.oninput = () => {
      if (this.recognition) {
        this.stopListening();
        this.promptStatus.textContent = 'Listening stopped.';
      }
      this.updatePrompt();
    };
    this.prompt.onchange = () => this.updatePrompt();
    this.promptForm.onsubmit = (e) => {
      e.preventDefault();
      void this.sendPrompt();
    };
    this.promptForm.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      this.closePrompt();
    };
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden || !this.recognition) return;
      this.stopListening();
      this.promptStatus.textContent = 'Listening stopped.';
    });
    root.append(this.el, this.promptForm);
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
    // in a headset Clippy moves into the scene (src/xr/clippy.ts): only the desktop overlay goes away
    engine.renderer.xr.addEventListener('sessionstart', () => {
      this.model?.hide();
      this.hideBubble();
      this.closePrompt();
    });
    engine.renderer.xr.addEventListener('sessionend', () => {
      this.stopVoice();
      this.schedule(0);
    });
  }

  connect(client: R2Client | null, wasm = false) {
    if (client && this.session?.client === client) return;
    this.askButton.hidden = true;
    this.sending = null;
    this.closePrompt();
    const session: Session | null = this.session = client ? {
      client, source: wasm ? Promise.resolve('fortune') : detect(client), kind: null, polling: false, seen: new Set(), working: false, nextFortuneAt: 0,
      tools: null, answered: new Set(), traces: new Map(), steps: [], conversation: null,
    } : null;
    void session?.source.then((source) => {
      session.kind = source;
      if (this.session === session) this.askButton.hidden = source === 'fortune';
    });
    this.stopVoice();
    this.vrQuestion = '';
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
    const target = e.target;
    if (!(target instanceof Node)) return false;
    if (this.promptForm.contains(target) && (e.key === 'Escape' || e.key === '!')) return true;
    return REPLY_KEYS.has(e.key) && (this.el.contains(target) || this.promptForm.contains(target) || target === this.askButton);
  }

  get hasHistory() { return this.replies.length > 0; }

  get inConversation() { return this.session?.conversation != null; }

  /** forget the conversation: the next question starts from scratch */
  newConversation(announce = true) {
    const session = this.session;
    if (!session) return;
    session.conversation = null;
    if (!announce) return;
    if (!this.summoned) this.toggle();
    this.fortune('New conversation. Ask me anything about this binary.');
  }

  openHistory() {
    if (!this.hasHistory) return;
    if (!this.summoned) this.toggle();
    this.saveReplyPosition();
    this.showReply(Math.max(0, this.replyIndex));
  }

  toggle() {
    this.summoned = !this.summoned;
    if (this.summoned) {
      // the desktop figure has its own renderer: not needed while the headset shows Clippy
      if (!this.engine.presenting) this.model ??= new ClippyModel(this.root, this.engine);
      this.react('surprised', 1.4);
    } else {
      this.hideBubble();
      this.closePrompt();
      this.stopSpeech();
      this.stopVoice();
    }
    this.schedule(0);
  }

  // ------------------------------------------------------------------ headset (ClippyVR)
  get isSummoned() { return this.summoned; }

  get isListening() { return this.vrRecognition !== null; }

  get addressing() { return this.speaking || performance.now() < this.addressUntil; }

  /** reading aloud, with the browser's voice or r3's server one */
  private get speaking() { return this.utterance !== null || this.playback !== null; }

  get reaction() { return this.face; }

  get voiceOn() { return this.voiceEnabled; }

  get replyTexts() { return this.replies.map((r) => r.text); }

  status() {
    const session = this.session;
    if (!session) return 'no binary open';
    if (session.kind === 'fortune') return 'fortunes only: questions need native r2 with r2ai';
    if (this.vrRecognition) return this.vrHeard ? `listening · “${this.vrHeard}”` : 'listening…';
    if (this.sending || session.working) return session.steps.length ? `working · ${session.steps[session.steps.length - 1]}` : 'thinking…';
    if (!this.summoned) return 'dismissed';
    const why = this.voiceUnavailable();
    return why ?? 'point at Clippy and pull the trigger to talk';
  }

  speechStatus() {
    const engine = !this.speech ? 'no browser TTS' : `${this.speech.getVoices().length} voices`;
    return `speech: ${engine} · ${this.lastSpeech}`;
  }

  testVoice() {
    if (!this.summoned) this.toggle();
    this.stopVoice();
    const text = 'Hello, I am r2clippy. Can you hear me?';
    this.notice(text);
    this.speak(text);
  }

  /** why push-to-talk can't listen, if it can't */
  private voiceUnavailable() {
    if (!this.voiceEnabled) return 'Voice is off. Turn it on to talk to me.';
    if (!this.speechRecognition) {
      return window.isSecureContext ? 'This browser has no speech recognition.' : 'Speech recognition needs HTTPS.';
    }
    return null;
  }

  talk() {
    if (this.vrRecognition) {
      this.vrRecognition.stop();
      return;
    }
    const session = this.session;
    if (!session) return;
    if (!this.summoned) this.toggle();
    void session.source.then((source) => {
      if (this.session !== session || this.vrRecognition || !this.summoned) return;
      if (source === 'fortune') return this.notice(AI_UNAVAILABLE);
      if (this.sending || session.working) return this.notice('Still working on your last question…');
      const why = this.voiceUnavailable();
      if (why) return this.notice(why);
      this.startVoice(session);
    });
  }

  private startVoice(session: Session) {
    const SpeechRecognition = this.speechRecognition!;
    const recognition = this.vrRecognition = new SpeechRecognition();
    let final = '';
    let failure = '';
    this.vrHeard = '';
    this.stopSpeech();
    this.hideBubble();
    recognition.lang = navigator.language;
    recognition.interimResults = true;
    recognition.onresult = ({ results }) => {
      if (this.vrRecognition !== recognition) return;
      const all = Array.from(results);
      final = all.filter((r) => r.isFinal).map((r) => r[0].transcript).join(' ').trim();
      this.vrHeard = all.map((r) => r[0].transcript).join(' ').replace(/\s+/g, ' ').trim();
    };
    recognition.onerror = ({ error }) => {
      failure = error === 'not-allowed' || error === 'service-not-allowed' ? 'I can’t use the microphone. Check its permission for this site.'
        : error === 'audio-capture' ? 'No microphone available.'
          : error === 'no-speech' ? 'I didn’t hear anything. Point at me and try again.'
            : 'Speech recognition failed. Point at me and try again.';
    };
    recognition.onend = () => {
      if (this.vrRecognition !== recognition) return;
      this.vrRecognition = null;
      const question = final || this.vrHeard;
      this.vrHeard = '';
      if (question && this.session === session) void this.vrSend(session, question);
      else this.notice(failure || 'I didn’t catch that. Point at me and try again.');
    };
    this.react('interested', 30);
    try {
      recognition.start();
    } catch {
      this.vrRecognition = null;
      this.notice('Could not start the microphone.');
    }
  }

  private stopVoice() {
    const recognition = this.vrRecognition;
    this.vrRecognition = null;
    this.vrHeard = '';
    recognition?.abort();
  }

  private async vrSend(session: Session, question: string) {
    if (this.sending) return;
    this.sending = session;
    this.vrQuestion = question;
    this.react('thinking', 3);
    try {
      await this.query(session, question);
    } catch (error) {
      this.vrQuestion = '';
      if (this.session === session) this.notice((error as Error).message);
    } finally {
      if (this.sending === session) this.sending = null;
      this.schedule(0);
    }
  }

  openReply(index: number) {
    if (!this.replies[index]) return;
    if (!this.summoned) this.toggle();
    this.stopVoice();
    this.saveReplyPosition();
    this.showReply(index);
    this.speak(this.replies[index].text);
  }

  vrFrame() {
    if (!this.summoned) return null;
    if (this.vrRecognition) return { label: 'r2clippy · listening', text: this.vrHeard || 'Ask me about this binary…', listening: true };
    if (this.bubbleDue(true, performance.now())) return { label: this.label.textContent ?? '', text: this.text.textContent ?? '', listening: false };
    if (this.vrQuestion && (this.sending || this.session?.working)) return { label: 'r2clippy · thinking…', text: `“${this.vrQuestion}”`, listening: false };
    return null;
  }

  holdBubble(ms: number) {
    this.expires = Math.max(this.expires, performance.now() + ms);
  }

  private react(face: Face, seconds: number) {
    this.model?.react(face, seconds);
    this.face = { face, until: this.engine.time + seconds };
  }

  togglePrompt() {
    if (this.promptForm.hidden) void this.ask();
    else this.closePrompt();
  }

  setVoiceEnabled(enabled: boolean) {
    this.voiceEnabled = enabled;
    this.voiceControl.setAttribute('aria-pressed', String(enabled));
    this.readButton.disabled = !enabled;
    if (!enabled) {
      this.stopSpeech();
      this.stopVoice();
      if (this.recognition) {
        const focused = document.activeElement === this.listen;
        this.stopListening();
        this.promptStatus.textContent = 'Listening stopped.';
        if (focused) this.prompt.focus();
        return;
      }
    }
    this.updatePrompt();
  }

  private async ask() {
    const session = this.session;
    if (!session || this.sending || this.engine.presenting) return;
    const source = await session.source;
    if (this.session !== session || this.engine.presenting || !this.promptForm.hidden) return;
    if (!this.summoned) this.toggle();
    if (source === 'fortune') return this.fortune(AI_UNAVAILABLE);
    if (document.pointerLockElement) document.exitPointerLock();
    this.promptForm.hidden = false;
    this.askButton.setAttribute('aria-expanded', 'true');
    this.hideBubble();
    this.stopSpeech();
    if (this.voiceEnabled) this.startListening();
    else this.updatePrompt();
    (this.recognition ? this.listen : this.prompt).focus();
  }

  private startListening() {
    if (!this.voiceEnabled || this.recognition || this.sending) return;
    const SpeechRecognition = this.speechRecognition;
    if (!SpeechRecognition) {
      this.promptStatus.textContent = window.isSecureContext
        ? 'Type or use your device’s dictation.'
        : 'Browser speech recognition needs HTTPS or localhost. You can still type.';
      this.updatePrompt();
      return;
    }

    const recognition = this.recognition = new SpeechRecognition();
    let heard = false;
    recognition.lang = navigator.language;
    recognition.onstart = () => {
      if (this.recognition === recognition) this.promptStatus.textContent = 'Listening…';
    };
    recognition.onresult = ({ results }) => {
      if (this.recognition !== recognition) return;
      const transcript = Array.from(results).filter((result) => result.isFinal).map((result) => result[0].transcript).join(' ').trim();
      if (!transcript) return;
      this.prompt.value = transcript;
      heard = true;
    };
    const finish = (message: string) => {
      if (this.recognition !== recognition) return;
      this.recognition = null;
      this.promptStatus.textContent = message;
      this.updatePrompt();
      if (document.activeElement === this.listen) this.prompt.focus();
    };
    recognition.onend = () => {
      if (this.recognition !== recognition) return;
      const send = heard && this.autoSend.checked;
      finish(heard ? 'Review your prompt, then send it.' : 'No speech detected.');
      if (send) void this.sendPrompt();
    };
    recognition.onerror = ({ error }) => {
      if (error === 'not-allowed') finish('Microphone access was denied. Check microphone permissions.');
      else if (error === 'service-not-allowed') finish('Speech recognition is unavailable or was denied.');
      else if (error === 'audio-capture') finish('No microphone available.');
      else if (error === 'no-speech') finish('No speech detected.');
      else finish('Speech recognition failed. Try again or type your prompt.');
    };
    this.promptStatus.textContent = 'Starting microphone…';
    this.updatePrompt();
    try {
      recognition.start();
    } catch {
      finish('Could not start the microphone. Try again or type your prompt.');
    }
  }

  private stopListening() {
    const recognition = this.recognition;
    this.recognition = null;
    recognition?.abort();
    this.updatePrompt();
  }

  private updatePrompt() {
    const sending = this.sending !== null;
    this.listen.textContent = this.recognition ? 'Stop listening' : 'Listen';
    this.askButton.disabled = sending;
    this.listen.disabled = sending || !this.voiceEnabled;
    this.autoSend.disabled = sending || !this.voiceEnabled;
    this.prompt.readOnly = sending;
    this.send.disabled = sending || this.recognition !== null || !this.prompt.value.trim();
  }

  private closePrompt() {
    const focused = this.promptForm.contains(document.activeElement);
    this.promptForm.hidden = true;
    this.askButton.setAttribute('aria-expanded', 'false');
    this.prompt.value = '';
    this.promptStatus.textContent = '';
    this.stopListening();
    if (focused) this.askButton.focus({ preventScroll: true });
  }

  private async sendPrompt() {
    const session = this.session;
    const prompt = this.prompt.value.trim();
    if (!session || !prompt || this.promptForm.hidden || this.sending || this.recognition) return;
    this.sending = session;
    this.promptStatus.textContent = 'Sending to r2ai…';
    this.updatePrompt();
    try {
      await this.query(session, prompt);
      if (this.session !== session) return;
      this.sending = null;
      this.closePrompt();
      this.schedule(0);
    } catch (error) {
      if (this.session === session) this.promptStatus.textContent = (error as Error).message;
    } finally {
      if (this.sending === session) {
        this.sending = null;
        this.updatePrompt();
      }
    }
  }

  /** Ask r2ai: queue an async task (continuing the conversation) or wait for a synchronous answer. Throws on failure. */
  private async query(session: Session, prompt: string) {
    const source = await session.source;
    let result;
    if (source === 'async') {
      if (session.working) throw new Error('Clippy is still answering the previous question.');
      await this.registerTools(session);
      if (this.session !== session) return;
      const fresh = () => session.client.cmd(`r2ai ${promptJSON({ instructions: PREFACE, question: prompt })} @e:${ASK_SETTINGS}`);
      // follow-ups continue the conversation; if that task can't be continued, start over
      const previous = session.conversation;
      result = previous === null ? await fresh()
        : await longCommand(session.client, `r2ai -sc ${previous} `, base64(prompt), ` @e:${ASK_SETTINGS}`);
      if (previous !== null && !QUEUED.test(plain(result.text)) && this.session === session) result = await fresh();
      const queued = plain(result.text).match(QUEUED);
      if (queued) session.conversation = Number(queued[1]);
    } else if (source === 'sync') {
      const { view, selected } = this.host.status();
      const functionName = selected === null ? undefined : this.host.model()?.fns[selected]?.name;
      result = await session.client.cmd(`r2ai Answer the question in this JSON object using the current r3 view as context: ${promptJSON({ view, functionName, question: prompt })} @e:r2ai.auto.query=false`);
    } else throw new Error(AI_UNAVAILABLE);
    if (this.session !== session) return;
    const reply = plain(result.text);
    if (result.err || !reply) throw new Error('r2ai returned no reply.');
    this.acceptReply(session, reply);
  }

  /** Mirror synchronous answers and track queued questions from the shell. */
  async commandReply(client: R2Client, command: string, output: string) {
    const session = this.session;
    if (!session || session.client !== client || !R2AI_PROMPT.test(command)) return;
    const source = await session.source;
    if (this.session !== session) return;
    const reply = plain(output);
    if (source === 'fortune') this.shell.println(`[r3] ${AI_UNAVAILABLE}`);
    else if (reply) this.acceptReply(session, reply);
    else this.shell.println('[r3] r2ai returned no reply.');
  }

  private acceptReply(session: Session, reply: string) {
    session.nextFortuneAt = performance.now() + FORTUNE_INTERVAL;
    if (QUEUED.test(reply)) {
      session.working = true;
      session.steps = [];
      this.showingReply = false;
    } else this.addReplies([reply]);
  }

  /** Offer the r3 tools to r2ai's async tasks in this r2 session (once per session). */
  private registerTools(session: Session) {
    session.tools ??= longCommand(session.client, 'r2ai -e async.tools=base64:', base64(JSON.stringify(CLIPPY_TOOLS))).then((r) => {
      if (r.err) throw new Error('r2ai rejected the r3 tools.');
    }).catch((error) => {
      session.tools = null;
      throw error;
    });
    return session.tools;
  }

  /** Answer one pending tool call: run an r3 tool, or approve an r2cmd. */
  private async serviceTask(session: Session, task: Task) {
    const key = `${task.id}:${task.pending_tool_sequence}`;
    if (session.answered.has(key)) return;
    session.answered.add(key);
    const trace = session.traces.get(task.id) ?? { r2: false, navigated: false };
    session.traces.set(task.id, trace);
    this.addStep(session, stepLabel(task));
    const seq = task.pending_tool_sequence ?? '';
    if (task.state === 'wait-approve') {
      let command = '';
      try { command = String(JSON.parse(task.pending_tool_args || '{}').command ?? ''); } catch { /* declined below */ }
      const blocked = !command.trim() || command.split(/[;|]/).some((part) => BLOCKED_R2.test(part.trim()));
      if (!blocked) trace.r2 = true;
      await session.client.cmd(`r2ai -${blocked ? 'sn' : 'sy'} ${task.id} ${seq}`);
      return;
    }
    let args: unknown = {};
    try { args = JSON.parse(task.pending_tool_args || '{}'); } catch { /* the tool reports missing arguments */ }
    if (ACTION_TOOLS.has(task.pending_tool ?? '')) trace.navigated = true;
    const result = await runClippyTool(this.host, task.pending_tool ?? '', args);
    if (this.session !== session) return;
    await longCommand(session.client, `r2ai -sr ${task.id} ${seq} `, base64(result));
  }

  private addStep(session: Session, step: string) {
    session.steps.push(step.length > 90 ? `${step.slice(0, 89)}…` : step);
    if (this.session !== session || this.showingReply) return;
    this.showSteps(session);
  }

  /** the bubble shows what Clippy is doing until the reply arrives */
  private showSteps(session: Session) {
    if (!session.steps.length) return;
    this.label.textContent = 'r2clippy · working…';
    this.pager.hidden = true;
    this.text.removeAttribute('tabindex');
    this.text.textContent = session.steps.slice(-3).join('\n');
    this.text.scrollTop = 0;
    this.expires = performance.now() + READ_GRACE;
  }

  private schedule(delay: number) {
    window.clearTimeout(this.timer);
    const session = this.session;
    // a question in flight keeps being served even if Clippy is dismissed
    if (!session || session.polling || (!this.summoned && !session.working)) return;
    this.timer = window.setTimeout(() => void this.poll(session), delay);
  }

  private async poll(session: Session) {
    session.polling = true;
    try {
      const source = await session.source;
      if (this.session !== session || (!this.summoned && !session.working)) return;
      if (source === 'async') await this.pollReplies(session);
      if (performance.now() >= session.nextFortuneAt && this.idleForFortune(session)) await this.pollFortune(session);
    } finally {
      session.polling = false;
      if (this.session === session) this.schedule(REPLY_INTERVAL);
    }
  }

  private async pollReplies(session: Session) {
    const tasks = await listTasks(session.client);
    if (this.session !== session || !tasks) return;
    const seen = new Set<number>();
    const replies: string[] = [];
    session.working = false;
    let moved = false;
    for (const task of tasks) {
      if (!Number.isInteger(task?.id)) continue;
      if (task.state === 'wait-frontend' || task.state === 'wait-approve') {
        session.working = true;
        await this.serviceTask(session, task);
        if (this.session !== session) return;
        continue;
      }
      if (task.state !== 'complete' && task.state !== 'error') {
        session.working ||= task.state !== 'cancelled';
        continue;
      }
      seen.add(task.id);
      if (session.seen.has(task.id)) continue;
      replies.push(plain(task.error || task.response || task.output || '') || 'r2ai returned no reply.');
      const trace = session.traces.get(task.id);
      if (trace?.r2 && !trace.navigated) moved = true;
      session.traces.delete(task.id);
    }
    if (moved) this.onR2Moved(session.client);
    session.seen = seen;
    if (session.working && !replies.length) this.react('thinking', REPLY_INTERVAL / 1000);
    this.addReplies(replies);
  }

  private idleForFortune(session: Session) {
    return this.session === session && this.summoned && !this.shell.isOpen && this.promptForm.hidden && !this.vrRecognition
      && !session.working && !this.sending && this.nextUnshown >= this.replies.length && !this.speaking && performance.now() >= this.expires;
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

  private fortune(text: string) {
    if (!text || text === 'No cookie is also a cookie') {
      const offset = 1 + Math.floor(Math.random() * (FORTUNES.length - 1));
      this.lastFortune = (this.lastFortune + offset) % FORTUNES.length;
      text = FORTUNES[this.lastFortune];
    }
    this.notice(text, 12_000);
    this.speak(text);
    this.react('curious', 2.8);
  }

  /** a line of Clippy's own in the bubble, not read aloud */
  private notice(text: string, ms = NOTICE_TIME) {
    this.showingReply = false;
    this.label.textContent = 'r2clippy';
    this.pager.hidden = true;
    this.text.removeAttribute('tabindex');
    this.text.textContent = text;
    this.text.scrollTop = 0;
    this.expires = performance.now() + ms;
  }

  private addReplies(texts: string[]) {
    if (!texts.length) return;
    for (const text of texts) this.replies.push({ text, scrollTop: 0, shown: false });
    this.updatePager();
    this.react('interested', 2.8);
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
    this.vrQuestion = '';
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
    this.speechRun++;
    const { utterance, playback } = this;
    if (!utterance && !playback) return;
    this.utterance = null;
    this.playback = null;
    if (utterance) this.speech?.cancel();
    playback?.stop();
    this.speechLabel(false);
  }

  /**
   * The fallback for browsers that can't speak (no speech synthesis, as in the Meta Quest browser, or no
   * voices at all): r3's server reads the text (server/tts.ts) and the page plays it through Web Audio.
   * The server takes about a second a sentence, so the text goes a sentence or two at a time, the next
   * one fetched while the last one plays.
   */
  private async speakFromServer(text: string, run: number) {
    // speaking from the first request on, so nothing (an idle fortune) starts over it while the audio loads
    this.playback = { stop() {} };
    this.lastSpeech = 'loading (server voice)…';
    const finish = (status: string) => {
      this.lastSpeech = status;
      if (run !== this.speechRun) return;
      this.playback = null;
      this.addressUntil = 0;
      this.speechLabel(false);
    };
    const fetchWav = async (part: string) => {
      const response = await fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: part }) });
      if (!response.ok) throw new Error(`r3's server could not speak (HTTP ${response.status})`);
      return response.arrayBuffer();
    };
    this.speechLabel(true);
    const parts = serverSpeechParts(text);
    try {
      let next: Promise<ArrayBuffer> | null = fetchWav(parts[0]);
      for (let i = 0; next; i++) {
        const wav: ArrayBuffer = await next;
        if (run !== this.speechRun) return;
        next = i + 1 < parts.length ? fetchWav(parts[i + 1]) : null;
        next?.catch(() => {}); // awaited on the next turn; an early failure isn't unhandled meanwhile
        const playback = await audio.playVoice(wav);
        if (!playback) throw new Error('audio has not started');
        if (run !== this.speechRun) return playback.stop();
        this.playback = playback;
        this.lastSpeech = 'speaking (server voice)';
        await playback.ended;
        if (run !== this.speechRun) return finish('interrupted (server voice)');
      }
      finish('spoke (server voice)');
    } catch (error) {
      console.warn(`[r3] Clippy's server voice failed: ${(error as Error).message}`);
      finish(`failed (server voice): ${(error as Error).message}`);
    }
  }

  private speak(text: string) {
    this.stopSpeech();
    if (!text || !this.summoned || !this.promptForm.hidden || this.vrRecognition) return;
    this.addressUntil = performance.now() + 2200;
    if (!this.voiceEnabled) {
      this.lastSpeech = 'Voice is off';
      return;
    }
    // replies may carry Markdown emphasis and code marks: read the words, not the symbols
    const spoken = text.replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
    const chunks = spoken.match(/.{1,220}(?:\s|$)|.{1,220}/gu) ?? [];
    if (!chunks.length) return;
    const speech = this.speech;
    if (!speech) {
      void this.speakFromServer(spoken, this.speechRun);
      return;
    }
    const lang = textLanguage(spoken);
    const voices = speech.getVoices().filter((v) => !this.brokenVoices.has(v.voiceURI));
    let voice = voiceFor(voices, lang);
    const run = this.speechRun;
    const done = () => {
      if (run !== this.speechRun) return;
      this.utterance = null;
      this.addressUntil = 0;
      this.speechLabel(false);
    };
    const play = (index: number) => {
      if (run !== this.speechRun) return;
      if (!chunks[index]) return done();
      const utterance = new SpeechSynthesisUtterance(chunks[index]);
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang ?? (lang === 'en' ? 'en-US' : lang);
      utterance.volume = 0.8;
      utterance.pitch = 1;
      utterance.rate = 0.97;
      this.utterance = utterance;
      const sent = performance.now();
      let started = false;
      // macOS Chrome lists voices that never speak (not downloaded, or Siri's), and its queue can stall:
      // a voice that errors, ends at once or stays silent is dropped for the browser's default voice
      const failed = (why: string) => {
        window.clearTimeout(watchdog);
        if (this.utterance !== utterance || run !== this.speechRun) return;
        console.warn(`[r3] Clippy's speech failed with ${voice ? `the voice “${voice.name}” (${voice.lang})` : 'the default voice'}: ${why}`);
        this.lastSpeech = `failed (${voice ? voice.name : 'default voice'}): ${why}`;
        if (!voice) {
          speech.cancel();
          // a browser with the API but no voices at all can't speak: r3's server reads the rest
          if (!speech.getVoices().length) {
            this.utterance = null;
            void this.speakFromServer(chunks.slice(index).join(' '), run);
            return;
          }
          // otherwise the browser's or the system's speech engine is stuck
          if (why === 'it never started') {
            console.warn('[r3] The speech engine isn’t answering. On macOS, run `killall speechsynthesisd` (or restart the browser); `say hello` in Terminal tells whether macOS speech works.');
          }
          return done();
        }
        this.brokenVoices.add(voice.voiceURI);
        voice = undefined;
        speech.cancel();
        // Chrome drops a speak() that comes right after cancel()
        window.setTimeout(() => play(index), 80);
      };
      // Chrome fires start as soon as a voice begins; nothing after 4 s means the engine never took it
      const watchdog = window.setTimeout(() => { if (!started) failed('it never started'); }, 4_000);
      utterance.onstart = () => {
        started = true;
        this.lastSpeech = `spoke with ${voice ? voice.name : 'the default voice'}`;
      };
      utterance.onend = () => {
        window.clearTimeout(watchdog);
        if (this.utterance !== utterance || run !== this.speechRun) return;
        // a voice that can't speak ends at once; real speech of a chunk takes far longer
        if (!started && performance.now() - sent < Math.min(800, chunks[index].length * 25)) return failed('it ended without speaking');
        play(index + 1);
      };
      utterance.onerror = ({ error }) => {
        if (error === 'interrupted' || error === 'canceled') {
          window.clearTimeout(watchdog);
          return;
        }
        if (error === 'not-allowed') {
          window.clearTimeout(watchdog);
          console.warn('[r3] Clippy can’t speak until you click or press a key in the page.');
          this.lastSpeech = 'not allowed before a click in the page';
          if (this.utterance === utterance) done();
          return;
        }
        failed(error);
      };
      try {
        speech.speak(utterance);
      } catch (error) {
        failed(String(error));
      }
    };
    this.speechLabel(true);
    // a queue left speaking or paused (Chrome can stall it) would hold ours back: clear it first
    const stale = speech.speaking || speech.pending;
    if (stale) speech.cancel();
    if (speech.paused) speech.resume();
    if (stale) window.setTimeout(() => play(0), 80);
    else play(0);
  }

  /** Bring up the next unread reply (and read it out) when the bubble can show; whether the bubble is up. */
  private bubbleDue(available: boolean, now: number) {
    if (available && this.nextUnshown < this.replies.length && (!this.showingReply || now >= this.expires)) {
      this.saveReplyPosition();
      this.showReply(this.nextUnshown);
      this.speak(this.replies[this.replyIndex].text);
    }
    const working = this.session?.working && this.session.steps.length > 0;
    return available && this.expires > now && this.text.hasChildNodes() && (this.showingReply || !this.session?.working || !!working);
  }

  private frame(dt: number, t: number) {
    if (!this.model) {
      if (!this.summoned) return;
      this.model = new ClippyModel(this.root, this.engine);
    }
    const reducedMotion = this.reducedMotion.matches;
    const reading = !this.el.hidden && (this.hoverBubble || this.el.contains(document.activeElement));
    const now = performance.now();
    const addressing = this.speaking || now < this.addressUntil;
    const canShowBubble = !this.shell.isOpen && this.promptForm.hidden;
    const patrol = canShowBubble && this.el.hidden && !addressing && this.engine.idleSeconds > 1.2 && !this.cameraInFlight();
    const drawn = this.model.render(dt, t, { summoned: this.summoned, still: reducedMotion, reading, addressing, patrol });
    const { head, feet } = this.model;
    const available = drawn && this.summoned && canShowBubble && Math.abs(head.x) < 1 && Math.abs(head.y) < 1;
    const show = this.bubbleDue(available, now);
    const timeLeft = this.expires - now;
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
