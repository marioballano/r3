import * as THREE from 'three';

/**
 * WristOS's screen: a canvas on a plane, drawn in r3's HUD style (dark glass, cyan frame, magenta
 * corner brackets). A frame is a tab bar, rows and a footer; tabs and selectable rows leave hit
 * regions behind so the ray can point at them.
 */

export type RowStyle = 'title' | 'addr' | 'body' | 'code' | 'prompt' | 'dim' | 'group' | 'item' | 'actions';

export interface Row {
  text: string;
  style: RowStyle;
  /** item number shown in its badge (1-9) */
  num?: number;
  /** the keypad cursor is on it */
  cursor?: boolean;
  /** hit-region id, for the ray */
  hit?: string;
  /** dimmed right-hand note (e.g. an address) */
  note?: string;
  keys?: { text: string; hit?: string; active?: boolean }[];
}

export interface Frame {
  tabs: string[];
  tab: number;
  rows: Row[];
  footer: string;
  pages: boolean;
  /** hit id under the ray */
  hover: string | null;
}

interface Region {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  hex?: boolean;
}

const RESOLUTION = 3;
const HEADER = 52;
export const MONO = '"JetBrains Mono", monospace';
const ROW_HEIGHT: Record<RowStyle, number> = { title: 34, addr: 28, body: 25, code: 17, prompt: 32, dim: 25, group: 26, item: 30, actions: 64 };

/** A canvas with matching ray and fingertip hit regions. */
export class PanelSurface {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  /** height / width */
  readonly aspect: number;
  private readonly canvas = document.createElement('canvas');
  protected readonly g: CanvasRenderingContext2D;
  private tex: THREE.CanvasTexture;
  protected readonly regions: Region[] = [];
  private readonly uv = new THREE.Vector2();

  constructor(private metres: number, readonly width: number, readonly height: number, name: string) {
    this.aspect = height / width;
    this.canvas.width = width * RESOLUTION;
    this.canvas.height = height * RESOLUTION;
    this.g = this.canvas.getContext('2d')!;
    this.g.scale(RESOLUTION, RESOLUTION);
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 8;
    // Draw over the world, then let the gloves depth-test against the panel itself.
    const mat = new THREE.MeshBasicMaterial({ map: this.tex, transparent: true, depthFunc: THREE.AlwaysDepth, toneMapped: false, fog: false });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(metres, metres * this.aspect), mat);
    this.mesh.name = name;
    this.mesh.renderOrder = 1600;
    this.mesh.frustumCulled = false;
  }

  /** The hit region at a uv on the plane, if any. */
  hit(uv: THREE.Vector2): string | null {
    const x = uv.x * this.width;
    const y = (1 - uv.y) * this.height;
    return this.regions.find(r => {
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) return false;
      if (!r.hex) return true;
      const dx = Math.abs((x - r.x0) / (r.x1 - r.x0) - 0.5);
      const dy = Math.abs((y - r.y0) / (r.y1 - r.y0) - 0.5);
      return dx * 0.5 + dy <= 0.5;
    })?.id ?? null;
  }

  localHit(local: THREE.Vector3) {
    const u = local.x / this.metres + 0.5;
    const v = local.y / (this.metres * this.aspect) + 0.5;
    return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? this.hit(this.uv.set(u, v)) : null;
  }

  protected glass() {
    const g = this.g;
    const { width: w, height: h } = this;
    this.regions.length = 0;
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#0a041a';
    g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(0, 240, 255, 0.45)';
    g.lineWidth = 2;
    g.strokeRect(1, 1, w - 2, h - 2);
    g.strokeStyle = '#ff2bd6';
    g.lineWidth = 4;
    const c = Math.min(32, h * 0.3);
    for (const [x, y, dx, dy] of [
      [2, 2, 1, 1],
      [w - 2, 2, -1, 1],
      [2, h - 2, 1, -1],
      [w - 2, h - 2, -1, -1],
    ]) {
      g.beginPath();
      g.moveTo(x, y + dy * c);
      g.lineTo(x, y);
      g.lineTo(x + dx * c, y);
      g.stroke();
    }
  }

  protected text(s: string, x: number, y: number, font: string, color: string, glow = 'transparent', max?: number) {
    const g = this.g;
    g.font = font;
    g.fillStyle = color;
    g.shadowColor = glow;
    g.shadowBlur = glow === 'transparent' ? 0 : 5;
    g.fillText(s, x, y, max);
    g.shadowBlur = 0;
  }

  protected upload() { this.tex.needsUpdate = true; }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.tex.dispose();
  }
}

export class Screen extends PanelSurface {
  outputLineHeight = 0;
  constructor(metres: number) {
    super(metres, 640, 640, 'wristos-screen');
  }

  /** The full screen. */
  draw(f: Frame) {
    const g = this.g;
    const { width: W, height: H } = this;
    this.glass();
    g.textBaseline = 'middle';

    const handle = 'chrome:grab', close = 'chrome:close';
    g.fillStyle = f.hover === handle ? '#283256' : '#151d37';
    g.fillRect(14, 8, W - 76, HEADER - 12);
    g.fillStyle = f.hover === close ? '#843269' : '#382044';
    g.fillRect(W - 56, 8, 42, HEADER - 12);
    this.text('WRIST OS', 26, HEADER / 2 + 2, '700 19px Orbitron, sans-serif', '#dff8ff');
    this.text('Pinch here to move', 216, HEADER / 2 + 2, `500 15px ${MONO}`, '#b6c4df');
    g.textAlign = 'center';
    this.text('×', W - 35, HEADER / 2 + 2, `700 28px ${MONO}`, '#fff3fa');
    g.textAlign = 'left';
    this.regions.push({ id: handle, x0: 14, y0: 0, x1: W - 62, y1: HEADER });
    this.regions.push({ id: close, x0: W - 56, y0: 0, x1: W - 14, y1: HEADER });

    // Two rows of full-cell hit targets leave room to poke or use a short ray.
    const rowHeight = 43;
    const columns = Math.ceil(f.tabs.length / 2);
    const tw = (W - 28) / columns;
    const barH = HEADER + rowHeight * 2 + 10;
    f.tabs.forEach((t, i) => {
      const x0 = 14 + (i % columns) * tw;
      const y0 = HEADER + 5 + Math.floor(i / columns) * rowHeight;
      const id = `tab:${i}`;
      const on = i === f.tab;
      if (on) {
        g.fillStyle = 'rgba(0, 240, 255, 0.85)';
        g.fillRect(x0 + 3, y0 + 3, tw - 6, rowHeight - 6);
      } else if (f.hover === id) {
        g.strokeStyle = '#ff2bd6';
        g.lineWidth = 2;
        g.strokeRect(x0 + 4, y0 + 4, tw - 8, rowHeight - 8);
      }
      g.textAlign = 'center';
      this.text(t, x0 + tw / 2, y0 + rowHeight / 2, `700 21px Orbitron, sans-serif`, on ? '#0a041a' : f.hover === id ? '#ff2bd6' : '#7fdfff');
      g.textAlign = 'left';
      this.regions.push({ id, x0, y0, x1: x0 + tw, y1: y0 + rowHeight });
    });
    g.strokeStyle = 'rgba(0, 240, 255, 0.35)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(14, barH + 0.5);
    g.lineTo(W - 14, barH + 0.5);
    g.stroke();

    // rows
    const pad = 26;
    const footY = H - 30;
    let y = barH + 14;
    for (const r of f.rows) {
      const h = ROW_HEIGHT[r.style];
      if (y + h > footY - 6) break;
      const cy = y + h / 2;
      if (r.keys?.length) {
        const width = (W - pad * 2) / r.keys.length;
        g.textAlign = 'center';
        r.keys.forEach(({ text, hit, active }, i) => {
          const x = pad + i * width;
          const hover = !!hit && hit === f.hover;
          g.fillStyle = active ? '#26748a' : hover ? 'rgba(255,43,214,0.3)' : hit ? 'rgba(0,240,255,0.16)' : '#1c1830';
          g.fillRect(x + 2, y + 2, width - 4, h - 4);
          this.text(text, x + width / 2, cy, `600 23px ${MONO}`, hit ? '#f4faff' : '#8586a7', 'transparent', width - 12);
          if (hit) this.regions.push({ id: hit, x0: x, y0: y, x1: x + width, y1: y + h });
        });
        g.textAlign = 'left';
      } else if (r.style === 'item') {
        const hov = !!r.hit && f.hover === r.hit;
        if (r.cursor || hov) {
          g.fillStyle = r.cursor ? 'rgba(0, 240, 255, 0.16)' : 'rgba(255, 43, 214, 0.12)';
          g.fillRect(pad - 10, y + 1, W - pad * 2 + 20, h - 2);
          g.fillStyle = r.cursor ? '#00f0ff' : '#ff2bd6';
          g.fillRect(pad - 10, y + 1, 4, h - 2);
        }
        if (r.num !== undefined) {
          g.strokeStyle = hov ? '#ff2bd6' : '#00f0ff';
          g.lineWidth = 1.5;
          g.strokeRect(pad + 0.5, cy - 10.5, 22, 21);
          g.textAlign = 'center';
          this.text(String(r.num), pad + 11.5, cy + 1, `700 14px Orbitron, sans-serif`, '#00f0ff');
          g.textAlign = 'left';
        }
        const tx = pad + 34;
        if (r.note) {
          g.textAlign = 'right';
          this.text(r.note, W - pad, cy, `500 15px ${MONO}`, '#8f7fc4');
          g.textAlign = 'left';
        }
        this.text(r.text, tx, cy, `500 18px ${MONO}`, r.cursor ? '#ffffff' : '#dff8ff', 'rgba(0,240,255,0.35)', W - pad - tx - (r.note ? 150 : 0));
        if (r.hit) this.regions.push({ id: r.hit, x0: pad - 10, y0: y, x1: W - pad + 10, y1: y + h });
      } else if (r.style === 'title') {
        this.text(r.text, pad, cy, `600 23px ${MONO}`, '#ffffff', 'rgba(255,43,214,0.9)', W - pad * 2);
      } else if (r.style === 'addr') {
        this.text(r.text, pad, cy, `500 20px ${MONO}`, '#fff200', 'rgba(255,242,0,0.6)', W - pad * 2);
      } else if (r.style === 'group') {
        this.text(r.text, pad, cy + 2, `700 13px Orbitron, sans-serif`, '#b08aff', 'rgba(138,61,255,0.7)', W - pad * 2);
      } else if (r.style === 'dim') {
        this.text(r.text, pad, cy, `500 16px ${MONO}`, '#b6c4df', 'transparent', W - pad * 2);
      } else if (r.style === 'code') {
        if (f.tabs[f.tab] === 'TERM') {
          this.outputLineHeight = h / W;
          this.regions.push({ id: 'output', x0: 14, x1: W - 14, y0: y, y1: y + h });
        }
        this.text(r.text, pad, cy, `500 15px ${MONO}`, '#f4f8ff', 'transparent', W - pad * 2);
      } else if (r.style === 'prompt') {
        g.fillStyle = '#17203a';
        g.fillRect(pad - 8, y + 3, W - (pad - 8) * 2, h - 6);
        this.text(r.text, pad, cy, `500 15px ${MONO}`, '#89f5ec', 'transparent', W - pad * 2);
      } else {
        this.text(r.text, pad, cy, `500 18px ${MONO}`, '#dff8ff', 'rgba(0,240,255,0.35)', W - pad * 2);
      }
      y += h;
    }

    // footer
    g.strokeStyle = 'rgba(0, 240, 255, 0.25)';
    g.beginPath();
    g.moveTo(14, footY - 6.5);
    g.lineTo(W - 14, footY - 6.5);
    g.stroke();
    this.text(f.footer, pad, footY + 10, `500 14px ${MONO}`, '#8f7fc4', 'transparent', W - pad * 2 - (f.pages ? 110 : 0));
    if (f.pages) {
      g.textAlign = 'center';
      this.text('◀', W - 102, footY + 11, `700 20px ${MONO}`, '#7fdfff');
      this.text('▶', W - 41, footY + 11, `700 20px ${MONO}`, '#7fdfff');
      g.textAlign = 'left';
      this.regions.push({ id: 'page:-1', x0: W - 133, y0: footY - 5, x1: W - 72, y1: H });
      this.regions.push({ id: 'page:1', x0: W - 72, y0: footY - 5, x1: W - 10, y1: H });
    }
    this.upload();
  }
}
