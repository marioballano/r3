// Browser-style navigation history across views.
export interface NavEntry {
  view: 'city' | 'constellation' | 'function' | 'interior';
  fi: number | null;
  addr: number | null;
  walking?: boolean;
  drone?: boolean;
  map?: boolean;
}

function sameMode(a: NavEntry, b: NavEntry) {
  return a.view === b.view && !!a.walking === !!b.walking && !!a.drone === !!b.drone && !!a.map === !!b.map;
}

export class NavHistory {
  private stack: NavEntry[] = [];
  private i = -1;
  onChange: () => void = () => {};

  push(e: NavEntry) {
    const cur = this.stack[this.i];
    if (cur && sameMode(cur, e) && cur.fi === e.fi) {
      if (cur.addr === e.addr) return;
      // Keep history meaningful while stepping through the same function.
      if (e.view !== 'city') {
        this.stack[this.i] = e;
        return this.onChange();
      }
    }
    this.stack = this.stack.slice(0, this.i + 1);
    this.stack.push(e);
    if (this.stack.length > 200) this.stack.shift();
    this.i = this.stack.length - 1;
    this.onChange();
  }

  back(): NavEntry | null {
    if (this.i <= 0) return null;
    this.i--;
    this.onChange();
    return this.stack[this.i];
  }

  backMode(): NavEntry | null {
    const current = this.stack[this.i];
    for (let i = this.i - 1; i >= 0; i--) {
      const entry = this.stack[i];
      if (!sameMode(current, entry)) return this.jump(entry);
    }
    return null;
  }

  forward(): NavEntry | null {
    if (this.i >= this.stack.length - 1) return null;
    this.i++;
    this.onChange();
    return this.stack[this.i];
  }

  /** Move the cursor to a specific entry (breadcrumb click). */
  jump(e: NavEntry): NavEntry | null {
    const k = this.stack.lastIndexOf(e);
    if (k < 0) return null;
    this.i = k;
    this.onChange();
    return e;
  }

  /** for tests / debugging */
  snapshot() {
    return { i: this.i, stack: this.stack.map((e) => ({ ...e })) };
  }

  trail(n = 6): { e: NavEntry; current: boolean }[] {
    const from = Math.max(0, this.i - n + 1);
    return this.stack.slice(from, this.i + 1).map((e, k) => ({ e, current: from + k === this.i }));
  }

  get canBack() {
    return this.i > 0;
  }
  get canForward() {
    return this.i < this.stack.length - 1;
  }
}
