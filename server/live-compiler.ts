import { watch } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { build, type Plugin } from 'vite';

export interface CompiledWorld {
  entries: Record<string, string>;
  files: Record<string, Buffer>;
}

export type CompilerMessage = { output: CompiledWorld; buildMs: number } | { error: string } | { notice: string };

const directory = path.resolve(process.argv[2]);
let changes = 0;
let built = 0;
let timer: ReturnType<typeof setTimeout>;
let running = false;
let lastChange = performance.now();
const dependencies = new Set<string>();

async function compile(): Promise<CompiledWorld> {
  const entries = new Map<string, string>();
  for (const file of await readdir(directory, { withFileTypes: true })) {
    const name = /^([a-z][a-z0-9-]*)\.world\.ts$/.exec(file.name)?.[1];
    if (name && file.isFile()) entries.set(name, path.join(directory, file.name));
  }
  if (!entries.size) return { entries: {}, files: {} };

  const prefix = '\0r3-world:';
  const imported = new Set<string>();
  const wrappers: Plugin = {
    name: 'r3-world-entries',
    resolveId: id => id.startsWith(prefix) ? id : undefined,
    load(id) {
      const source = entries.get(id.slice(prefix.length));
      if (!id.startsWith(prefix) || !source) return;
      return `import * as entry from ${JSON.stringify(source)};
        function transfers(value, seen = new Set(), buffers = new Set()) {
          if (!value || typeof value !== 'object' || seen.has(value)) return buffers;
          seen.add(value);
          const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
          if (buffer instanceof ArrayBuffer) buffers.add(buffer);
          else if (!ArrayBuffer.isView(value)) for (const child of Object.values(value)) transfers(child, seen, buffers);
          return buffers;
        }
        self.onmessage = async ({ data }) => {
          try {
            if (Reflect.get(entry, 'analysis') === true && data === null) {
              self.postMessage({ analysis: true });
              return;
            }
            const value = await entry.default(data);
            self.postMessage({ value }, [...transfers(value)]);
          }
          catch (error) { self.postMessage({ error: String(error) }); }
        };`;
    },
    generateBundle() {
      for (const file of this.getWatchFiles()) if (path.isAbsolute(file)) imported.add(file);
    },
  };
  const result = await build({
    configFile: false, publicDir: false, base: './', logLevel: 'silent', plugins: [wrappers],
    build: {
      target: 'es2022', write: false, minify: false, assetsInlineLimit: 0,
      rollupOptions: { input: Object.fromEntries([...entries.keys()].map(name => [name, prefix + name])) },
    },
  });
  if (!('output' in result)) throw new Error('Expected a single scene bundle');
  const output: CompiledWorld = { entries: {}, files: {} };
  for (const file of result.output) {
    if (file.type === 'chunk' && file.isEntry) output.entries[file.name] = file.fileName;
    output.files[file.fileName] = Buffer.from(file.type === 'chunk' ? file.code : file.source as Uint8Array);
  }
  dependencies.clear();
  for (const file of imported) dependencies.add(file);
  return output;
}

function send(message: CompilerMessage) { process.send?.(message); }

async function rebuild() {
  if (running || built === changes) return;
  running = true;
  const generation = changes;
  try {
    const output = await compile();
    if (generation === changes) send({ output, buildMs: performance.now() - lastChange });
  } catch (error) {
    if (generation === changes) send({ error: (error as Error).message });
  } finally {
    running = false;
    built = generation;
    if (changes !== built) schedule();
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => void rebuild(), 75);
}

function invalidate() { lastChange = performance.now(); changes++; schedule(); }

const source = path.resolve('src');
if (path.dirname(directory) !== source) watch(directory, { recursive: true }, invalidate);
watch(source, { recursive: true }, (_event, file) => {
  if (!file) return invalidate();
  const changed = path.resolve(source, file);
  if (changed.startsWith(directory + path.sep) || changed === directory || dependencies.has(changed)) invalidate();
  else if (/\.(?:ts|css|html)$/.test(file)) send({ notice: `Runtime file ${path.relative(process.cwd(), changed)} changed. Restart r3 when ready to use it.` });
});

process.on('disconnect', () => process.exit(0));
invalidate();
