import { MONO, PanelSurface } from './screen';

const LETTERS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const SYMBOLS = ['!@#$%^&*()', '-_=+[]{}\\|', `;:'",.<>/?`, '`~'];
const PAD = 14;
const KEY = 46;
const LETTER_WIDTH = 470;

export interface KeyboardState {
  shifted: boolean;
  symbols: boolean;
  busy: boolean;
}

export class TerminalKeyboard extends PanelSurface {
  private drawn = '';

  constructor(metres: number) {
    super(metres, 640, 308, 'wristos-terminal-keyboard');
  }

  draw({ shifted, symbols, busy }: KeyboardState, hover: string | null) {
    const key = `${shifted}:${symbols}:${busy}:${hover}`;
    if (key === this.drawn) return;
    this.drawn = key;
    this.glass();
    this.g.textAlign = 'center';
    this.g.textBaseline = 'middle';
    const paint = (label: string, action: string | null, x: number, y: number, w: number, h: number, accent = false) => {
      const id = action ? `term:${action}` : null;
      this.g.fillStyle = id && id === hover ? '#743568' : accent ? '#20596c' : '#172744';
      this.g.fillRect(x + 2, y + 2, w - 4, h - 4);
      const size = action?.startsWith('char:') || action === 'erase' ? 26 : accent ? 22 : 17;
      this.text(label, x + w / 2, y + h / 2, `600 ${size}px ${MONO}`, '#f4faff', 'transparent', w - 12);
      if (id) this.regions.push({ id, x0: x, y0: y, x1: x + w, y1: y + h });
    };
    const width = this.width - 2 * PAD;
    const tools = [['Previous cmd', 'prev'], ['Next cmd', 'next'], ['Output ▲', 'older'], ['Output ▼', 'newer']];
    tools.forEach(([text, id], i) => paint(text, id, PAD + i * width / tools.length, PAD, width / tools.length, 40));

    const y = PAD + 46;
    const cell = LETTER_WIDTH / 10;
    (symbols ? SYMBOLS : LETTERS).forEach((row, i) => {
      const chars = [...(shifted ? row.toUpperCase() : row)];
      const left = PAD + (LETTER_WIDTH - chars.length * cell) / 2;
      chars.forEach((char, j) => paint(char, `char:${char}`, left + j * cell, y + i * KEY, cell, KEY));
    });
    const right = PAD + LETTER_WIDTH;
    const rail = width - LETTER_WIDTH;
    paint('⌫', 'erase', right, y, rail, KEY);
    paint(busy ? 'Running…' : '↵ Return', busy ? null : 'run', right, y + KEY, rail, 3 * KEY, true);

    const bottom = y + 4 * KEY;
    const modeWidth = 120;
    paint(symbols ? 'ABC' : 'Symbols', 'symbols', PAD, bottom, modeWidth, KEY);
    if (!symbols) paint('Shift', 'shift', PAD + modeWidth, bottom, modeWidth, KEY, shifted);
    const space = (symbols ? 1 : 2) * modeWidth;
    paint('Space', 'space', PAD + space, bottom, width - space, KEY);
    this.upload();
  }
}
