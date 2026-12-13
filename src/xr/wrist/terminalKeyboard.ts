import { MONO, PanelSurface } from './screen';

const LETTERS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const SYMBOLS = ['!@#$%^&*()', '-_=+[]{}\\|', `;:'",.<>/?`, '`~'];
const HEX = ['ABC', 'D789', 'E456F', '0123'];
const PAD = 14;
const KEY = 46;
const LETTER_WIDTH = 470;
const PRESS_FLASH_MS = 170;

export interface KeyboardState {
  field?: 'filter' | 'path';
  shifted: boolean;
  mode: 'text' | 'symbols' | 'hex';
  busy: boolean;
}

export class TerminalKeyboard extends PanelSurface {
  private drawn = '';
  private readonly flashes = new Map<string, number | null>();

  constructor(metres: number) {
    super(metres, 640, 308, 'wristos-terminal-keyboard');
  }

  flash(region: string) {
    this.flashes.set(region.toLowerCase(), null);
  }

  expireFlashes(now: number) {
    let changed = false;
    for (const [region, until] of this.flashes) {
      if (until === null || now < until) continue;
      this.flashes.delete(region);
      changed = true;
    }
    return changed;
  }

  draw({ shifted, mode, busy, field }: KeyboardState, hovered: ReadonlySet<string>) {
    // Start the flash on the first frame that displays it, even after a slow XR frame.
    const now = performance.now();
    for (const [region, until] of this.flashes) {
      if (until === null) this.flashes.set(region, now + PRESS_FLASH_MS);
    }
    const key = JSON.stringify([shifted, mode, busy, field, [...hovered], ...this.flashes.keys()]);
    if (key === this.drawn) return;
    this.drawn = key;
    this.glass();
    this.g.textAlign = 'center';
    this.g.textBaseline = 'middle';
    const paint = (label: string, action: string, x: number, y: number, w: number, h: number, accent = false, disabled = false) => {
      const id = `term:${action}`;
      const pressed = this.flashes.has(id.toLowerCase());
      const hover = hovered.has(id) && !disabled;
      this.g.fillStyle = pressed ? '#b8fff0' : hover ? '#743568' : accent ? '#20596c' : '#172744';
      this.g.fillRect(x + 2, y + 2, w - 4, h - 4);
      if (hover && !pressed) {
        this.g.strokeStyle = '#ff8ce8';
        this.g.lineWidth = 2;
        this.g.strokeRect(x + 3, y + 3, w - 6, h - 6);
      }
      const size = action.startsWith('char:') || action === 'erase' ? 26 : accent ? 22 : 17;
      this.text(label, x + w / 2, y + h / 2, `600 ${size}px ${MONO}`, pressed ? '#071d24' : '#f4faff', 'transparent', w - 12);
      if (!disabled) this.regions.push({ id, x0: x, y0: y, x1: x + w, y1: y + h });
    };
    const width = this.width - 2 * PAD;
    const tools = field ? [['Filter', 'filter'], ['Path', 'path'], ['Clear', 'clear'], ['/', 'char:/']]
      : [['Previous cmd', 'prev'], ['Next cmd', 'next'], ['Output ▲', 'older'], ['Output ▼', 'newer']];
    tools.forEach(([text, id], i) => paint(text, id, PAD + i * width / tools.length, PAD, width / tools.length, 40, id === field));

    const y = PAD + 46;
    const right = PAD + LETTER_WIDTH;
    const rail = width - LETTER_WIDTH;
    paint('⌫', 'erase', right, y, rail, KEY);
    const enter = field ? field === 'path' ? 'Open' : 'Done' : busy ? 'Running…' : '↵ Return';
    paint(enter, 'run', right, y + KEY, rail, (mode === 'hex' ? 4 : 3) * KEY, true, busy);

    if (mode === 'hex') {
      const side = 112;
      paint('TEXT', 'text', PAD, y, side, KEY);
      paint('0x', 'char:0x', PAD, y + KEY, side, 2 * KEY, true);
      paint('Space', 'space', PAD, y + 3 * KEY, side, KEY);
      this.drawHexes((PAD + side + right) / 2, y + 6, hovered);
    } else {
      const cell = LETTER_WIDTH / 10;
      const rows = mode === 'symbols' ? SYMBOLS : LETTERS;
      const rowHeight = 4 * KEY / rows.length;
      rows.forEach((row, i) => {
        const chars = [...(shifted ? row.toUpperCase() : row)];
        const left = PAD + (LETTER_WIDTH - chars.length * cell) / 2;
        chars.forEach((char, j) => paint(char, `char:${char}`, left + j * cell, y + i * rowHeight, cell, rowHeight));
      });

      const bottom = y + 4 * KEY;
      const modeWidth = 110;
      paint('HEX', 'hex', PAD, bottom, modeWidth, KEY, true);
      paint(mode === 'symbols' ? 'TEXT' : 'Symbols', mode === 'symbols' ? 'text' : 'symbols', PAD + modeWidth, bottom, modeWidth, KEY);
      if (mode === 'text') paint('Shift', 'shift', PAD + 2 * modeWidth, bottom, modeWidth, KEY, shifted);
      const space = (mode === 'symbols' ? 2 : 3) * modeWidth;
      paint('Space', 'space', PAD + space, bottom, width - space, KEY);
    }
    this.upload();
  }

  private drawHexes(center: number, top: number, hovered: ReadonlySet<string>) {
    const pitch = 33.5;
    const radius = 31;
    const half = Math.sqrt(3) * radius / 2;
    const stride = Math.sqrt(3) * pitch;
    const g = this.g;
    HEX.forEach((row, i) => {
      const y = top + pitch * (1 + 1.5 * i);
      const left = center - (row.length - 1) * stride / 2;
      [...row].forEach((char, j) => {
        const x = left + j * stride;
        const id = `term:char:${char}`;
        const pressed = this.flashes.has(id.toLowerCase());
        g.beginPath();
        g.moveTo(x, y - radius);
        g.lineTo(x + half, y - radius / 2);
        g.lineTo(x + half, y + radius / 2);
        g.lineTo(x, y + radius);
        g.lineTo(x - half, y + radius / 2);
        g.lineTo(x - half, y - radius / 2);
        g.closePath();
        const hover = hovered.has(id);
        g.fillStyle = pressed ? '#ffe09c' : hover ? '#61401c' : '#231c20';
        g.fill();
        g.lineWidth = hover ? 3 : 2;
        g.strokeStyle = hover ? '#fff1aa' : '#ffbd52';
        g.shadowColor = '#ff9c36';
        g.shadowBlur = 7;
        g.stroke();
        g.shadowBlur = 0;
        this.text(char, x, y, `600 30px ${MONO}`, pressed ? '#291604' : '#fff7ea');
        // Tile the hit areas up to the midpoint between keys, including the painted gutters.
        this.regions.push({ id, x0: x - stride / 2, y0: y - pitch, x1: x + stride / 2, y1: y + pitch, hex: true });
      });
    });
  }
}
