import * as THREE from 'three';

/**
 * WristOS's screen: a canvas on a plane, drawn in r3's HUD style (dark glass, cyan frame, magenta
 * corner brackets). A frame is a tab bar, rows and a footer; tabs and selectable rows leave hit
 * regions behind so the ray can point at them.
 */

export type RowStyle = 'title' | 'addr' | 'body' | 'dim' | 'group' | 'item' | 'keys';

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
  keys?: { text: string; hit: string }[];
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
}

const W = 640;
const H = 590;
const MONO = '"JetBrains Mono", monospace';

export class Screen {
  readonly mesh: THREE.Mesh;
  /** height / width */
  readonly aspect = H / W;
  private canvas = document.createElement('canvas');
  private g: CanvasRenderingContext2D;
  private tex: THREE.CanvasTexture;
  private regions: Region[] = [];

  constructor(private metres: number) {
    this.canvas.width = W;
    this.canvas.height = H;
    this.g = this.canvas.getContext('2d')!;
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 4;
    const mat = new THREE.MeshBasicMaterial({ map: this.tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(metres, metres * this.aspect), mat);
    this.mesh.name = 'wristos-screen';
    this.mesh.renderOrder = 1600;
    this.mesh.frustumCulled = false;
  }

  get material() {
    return this.mesh.material as THREE.MeshBasicMaterial;
  }

  /** The hit region at a uv on the plane, if any. */
  hit(uv: THREE.Vector2): string | null {
    const x = uv.x * W;
    const y = (1 - uv.y) * H;
    return this.regions.find((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1)?.id ?? null;
  }

  touch(point: THREE.Vector3, radius: number): { hit: string | null; normal: THREE.Vector3 } | null {
    const local = this.mesh.worldToLocal(point.clone());
    const depth = radius / this.mesh.getWorldScale(new THREE.Vector3()).x;
    const u = local.x / this.metres + 0.5;
    const v = local.y / (this.metres * this.aspect) + 0.5;
    if (Math.abs(local.z) > depth || u < 0 || u > 1 || v < 0 || v > 1) return null;
    return { hit: this.hit(new THREE.Vector2(u, v)), normal: new THREE.Vector3(0, 0, 1).transformDirection(this.mesh.matrixWorld) };
  }

  private glass(h: number) {
    const g = this.g;
    g.fillStyle = 'rgba(10, 4, 26, 0.86)';
    g.fillRect(0, 0, W, h);
    g.strokeStyle = 'rgba(0, 240, 255, 0.45)';
    g.lineWidth = 2;
    g.strokeRect(1, 1, W - 2, h - 2);
    g.strokeStyle = '#ff2bd6';
    g.lineWidth = 4;
    const c = Math.min(32, h * 0.3);
    for (const [x, y, dx, dy] of [
      [2, 2, 1, 1],
      [W - 2, 2, -1, 1],
      [2, h - 2, 1, -1],
      [W - 2, h - 2, -1, -1],
    ]) {
      g.beginPath();
      g.moveTo(x, y + dy * c);
      g.lineTo(x, y);
      g.lineTo(x + dx * c, y);
      g.stroke();
    }
  }

  private text(s: string, x: number, y: number, font: string, color: string, glow = 'transparent', max?: number) {
    const g = this.g;
    g.font = font;
    g.fillStyle = color;
    g.shadowColor = glow;
    g.shadowBlur = glow === 'transparent' ? 0 : 8;
    g.fillText(s, x, y, max);
    g.shadowBlur = 0;
  }

  /** The full screen. */
  draw(f: Frame) {
    const g = this.g;
    this.regions = [];
    g.clearRect(0, 0, W, H);
    this.glass(H);
    g.textBaseline = 'middle';

    // Two rows of full-cell hit targets leave room to poke or use a short ray.
    const rowHeight = 49;
    const columns = Math.ceil(f.tabs.length / 2);
    const tw = (W - 28) / columns;
    const barH = rowHeight * 2 + 10;
    f.tabs.forEach((t, i) => {
      const x0 = 14 + (i % columns) * tw;
      const y0 = 5 + Math.floor(i / columns) * rowHeight;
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
      const h = r.style === 'keys' ? 43 : r.style === 'title' ? 34 : r.style === 'addr' ? 28 : r.style === 'group' ? 26 : r.style === 'item' ? 30 : 25;
      if (y + h > footY - 6) break;
      const cy = y + h / 2;
      if (r.keys?.length) {
        const width = (W - pad * 2) / r.keys.length;
        g.textAlign = 'center';
        r.keys.forEach(({ text, hit }, i) => {
          const x = pad + i * width;
          const hover = hit === f.hover;
          g.fillStyle = hover ? 'rgba(255,43,214,0.3)' : 'rgba(0,240,255,0.16)';
          g.fillRect(x + 2, y + 2, width - 4, h - 4);
          this.text(text, x + width / 2, cy, `600 20px ${MONO}`, '#dff8ff', 'transparent', width - 9);
          this.regions.push({ id: hit, x0: x, y0: y, x1: x + width, y1: y + h });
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
        this.text(r.text, pad, cy, `500 15px ${MONO}`, '#8f7fc4', 'transparent', W - pad * 2);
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
    this.tex.needsUpdate = true;
  }

  /** Dimmed: a single status strip along the top (the rest stays clear). */
  drawMini(line: string) {
    const g = this.g;
    this.regions = [];
    g.clearRect(0, 0, W, H);
    this.glass(52);
    g.textBaseline = 'middle';
    this.text('WRIST OS', 22, 27, `800 14px Orbitron, sans-serif`, '#ff2bd6', 'rgba(255,43,214,0.8)');
    this.text(line, 128, 27, `500 17px ${MONO}`, '#dff8ff', 'rgba(0,240,255,0.35)', W - 150);
    this.tex.needsUpdate = true;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.tex.dispose();
  }
}
