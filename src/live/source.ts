const BASE = '/__r3/live';

interface SourceText { text: string; version: string }

export class LiveSource {
  files: string[] = [];
  file = '';
  text = '';
  cursor = 0;
  editing = false;
  message = '';
  code = '';
  busy = false;
  private token = '';
  private version: string | null = null;
  private saved = '';

  get paired() { return !!this.token; }
  get dirty() { return this.text !== this.saved; }

  private async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(BASE + path, {
      method,
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...(this.token && { Authorization: `Bearer ${this.token}` }) },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const { error } = await response.json().catch(() => ({}));
      throw new Error(error ?? `World source request failed (${response.status})`);
    }
    return response.json() as Promise<T>;
  }

  private async run(task: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.message = '';
    try { await task(); }
    catch (error) { this.message = (error as Error).message; }
    finally { this.busy = false; }
  }

  pair() {
    return this.run(async () => {
      const { token } = await this.request<{ token: string }>('/pair', 'POST', { code: this.code });
      this.code = '';
      this.token = token;
      this.files = (await this.request<{ files: string[] }>('/source')).files;
    });
  }

  open(file: string) {
    return this.run(async () => {
      if (this.dirty && this.file !== file) throw new Error('Save or discard this file first');
      const result = await this.request<SourceText>(`/source?file=${encodeURIComponent(file)}`);
      this.file = file;
      this.text = this.saved = result.text;
      this.version = result.version;
      this.cursor = 0;
      this.editing = false;
    });
  }

  create(file: string) {
    if (this.busy || this.dirty || this.files.includes(file)) return;
    this.file = file;
    this.version = null;
    this.saved = '';
    this.text = "export default () => ({ kind: 'props', batches: [] });\n";
    this.cursor = 0;
    this.editing = false;
  }

  discard() {
    this.text = this.saved;
    this.cursor = 0;
    this.editing = false;
    this.message = '';
  }

  close() {
    if (this.dirty || this.busy) return;
    this.file = '';
    this.editing = false;
  }

  save() {
    if (!this.file || !this.dirty) return;
    return this.run(async () => {
      const { file, text, version } = this;
      const result = await this.request<SourceText>(`/source?file=${encodeURIComponent(file)}`, 'PUT', { text, version });
      this.saved = result.text;
      this.version = result.version;
      if (!this.files.includes(file)) this.files = [...this.files, file].sort();
      this.message = 'Saved. Waiting for the world build…';
    });
  }

  get lineNumber() { return this.text.slice(0, this.cursor).split('\n').length; }
  get lineStart() { return this.cursor ? this.text.lastIndexOf('\n', this.cursor - 1) + 1 : 0; }
  get lineEnd() {
    const end = this.text.indexOf('\n', this.cursor);
    return end < 0 ? this.text.length : end;
  }

  move(offset: number) { this.cursor = Math.max(0, Math.min(this.text.length, this.cursor + offset)); }

  line(offset: number) {
    const column = this.cursor - this.lineStart;
    const index = this.lineNumber - 1 + offset;
    const lines = this.text.split('\n');
    if (index >= 0 && index < lines.length) this.cursor = lines.slice(0, index).join('\n').length + Number(index > 0) + Math.min(column, lines[index].length);
  }

  insert(value: string) {
    if (this.busy) return;
    this.text = this.text.slice(0, this.cursor) + value + this.text.slice(this.cursor);
    this.cursor += value.length;
  }

  backspace() {
    if (this.busy || !this.cursor) return;
    this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
    this.cursor--;
  }

  key(event: KeyboardEvent) {
    if (!this.editing) return false;
    if (event.key === 'Escape') this.editing = false;
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') void this.save();
    else if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return false;
    else if (event.key === 'Backspace') this.backspace();
    else if (event.key === 'Enter') this.insert('\n');
    else if (event.key === 'Tab') this.insert('  ');
    else if (event.key === 'ArrowLeft') this.move(-1);
    else if (event.key === 'ArrowRight') this.move(1);
    else if (event.key === 'ArrowUp') this.line(-1);
    else if (event.key === 'ArrowDown') this.line(1);
    else if (event.key === 'Home') this.cursor = this.lineStart;
    else if (event.key === 'End') this.cursor = this.lineEnd;
    else if (event.key.length === 1) this.insert(event.key);
    else return false;
    return true;
  }
}
