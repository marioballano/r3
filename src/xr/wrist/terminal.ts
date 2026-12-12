import type { Row } from './screen';
import type { Tab } from './tabs';

const KEYSETS = ['abcdefghijklmnopqrstuvwxyz0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', `!@#$%^&*()-_=+[]{}\\|;:'",.<>/?` + '`~'];
const OUTPUT_LINES = 160;
const VISIBLE_LINES = 4;
const MAX_COMMAND = 1024;
type RunCommand = (command: string, write: (text: string) => void, cols: number) => Promise<void>;

export class WristTerminal {
  private draft = '';
  private output: string[] = [];
  private history: string[] = [];
  private cursor = 0;
  private scroll = 0;
  private keyset = 0;
  private busy = false;

  constructor(private readonly runCommand: RunCommand) {}

  private write(text: string) {
    const plain = text.slice(-24000).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    const lines = plain.replace(/\t/g, '  ').trimEnd().split('\n').flatMap(line => line.match(/.{1,52}/gu) ?? ['']);
    this.output = [...this.output, ...lines].slice(-OUTPUT_LINES);
    this.scroll = 0;
  }

  private async submit() {
    const cmd = this.draft.trim();
    if (this.busy || !cmd) return;
    if (cmd !== this.history.at(-1)) this.history = [...this.history, cmd].slice(-60);
    this.cursor = this.history.length;
    this.draft = '';
    this.write(`> ${cmd}`);
    this.busy = true;
    try {
      await this.runCommand(cmd, text => this.write(text), 52);
    } catch (e) {
      this.write(e instanceof Error ? e.message : String(e));
    } finally {
      this.busy = false;
    }
  }

  private recall(step: number) {
    this.cursor = Math.min(this.history.length, Math.max(0, this.cursor + step));
    this.draft = this.history[this.cursor] ?? '';
  }

  private scrollBy(lines: number) {
    this.scroll = Math.min(Math.max(0, this.output.length - VISIBLE_LINES), Math.max(0, this.scroll + lines));
  }

  insert(text: string) {
    this.draft = (this.draft + text.replace(/[\r\n\t]/g, ' ')).slice(0, MAX_COMMAND);
  }

  key(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false;
    if (e.key === 'Enter') { if (!e.repeat) void this.submit(); }
    else if (e.key === 'Backspace') this.draft = this.draft.slice(0, -1);
    else if (e.key === 'ArrowUp') this.recall(-1);
    else if (e.key === 'ArrowDown') this.recall(1);
    else if (e.key === 'PageUp') this.scrollBy(VISIBLE_LINES);
    else if (e.key === 'PageDown') this.scrollBy(-VISIBLE_LINES);
    else if (e.key.length === 1) this.insert(e.key);
    else return false;
    return true;
  }

  press(id: string) {
    if (id.startsWith('char:')) return this.insert(id.slice(5));
    switch (id) {
      case 'run': void this.submit(); break;
      case 'mode': this.keyset = (this.keyset + 1) % KEYSETS.length; break;
      case 'space': this.insert(' '); break;
      case 'erase': this.draft = this.draft.slice(0, -1); break;
      case 'prev': this.recall(-1); break;
      case 'next': this.recall(1); break;
      case 'older': this.scrollBy(VISIBLE_LINES); break;
      case 'newer': this.scrollBy(-VISIBLE_LINES); break;
    }
  }

  rows(ready: boolean): Row[] {
    if (!ready) return [{ text: 'Open a binary to use the terminal', style: 'dim' }];
    const end = this.output.length - this.scroll;
    const rows: Row[] = [{ text: `> ${this.draft.length > 49 ? '…' : ''}${this.draft.slice(-49)}▏`, style: 'addr' }];
    const lines = this.output.slice(Math.max(0, end - VISIBLE_LINES), end);
    for (let i = 0; i < VISIBLE_LINES; i++) rows.push({ text: lines[i] ?? '', style: 'body' });
    const button = (text: string, id: string) => ({ text, hit: `term:${id}` });
    rows.push({ text: '', style: 'keys', keys: [
      button(this.busy ? 'Running…' : 'Run', 'run'), button('Prev cmd', 'prev'), button('Next cmd', 'next'),
      button('Older ▲', 'older'), button('Newer ▼', 'newer'),
    ] });
    const keys = [...KEYSETS[this.keyset]].map(char => button(char, `char:${char}`));
    for (let i = 0; i < keys.length; i += 9) rows.push({ text: '', style: 'keys', keys: keys.slice(i, i + 9) });
    rows.push({ text: '', style: 'keys', keys: [button(['ABC', 'Symbols', 'abc'][this.keyset], 'mode'), button('Space', 'space'), button('⌫', 'erase')] });
    return rows;
  }
}

export const terminal: Tab = {
  name: 'TERM',
  view: c => ({ head: c.terminal.rows(c.ready), items: [] }),
};
