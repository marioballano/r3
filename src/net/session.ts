// Analysis and inspection use only the command interface: no Node or HTTP dependency.
import { validEntropy } from './entropy';
import type { BinInfo, FnGraph, FunctionsMsg, InfoMsg, InspectMsg } from '../types';
import { buildGraph, describeFunctions, parseBlocks, type AflEntry, type XrefEntry } from './graph';
import type { Analysis, CityIdentity, CityRefresh, CitySelection, CommandTransport, Handlers, NearbyCity, OutMsg, R2Client, Target } from './client';

const sample = <T>(a: T[], n: number): T[] => a.length <= n ? a : Array.from({ length: n }, (_, i) => a[Math.floor(i * a.length / n)]);
const clipped = (s: string) => s.length > 512 * 1024 ? s.slice(0, 512 * 1024) + '\n[r3] output truncated\n' : s;
type OpenFile = { fd: number; uri: string; size: number; raised: boolean };
type OpenBinary = { iofd: number; bfid: number; name?: string; addr?: number };
type AddressMap = { fd: number; from: number; to: number };
type OpenCity = OpenFile & { path: string; bfid?: number; key: string; maps: AddressMap[] };
type CityFiles = { cities: OpenCity[]; raised?: OpenCity; seek: number };
type CitySnapshot = { info: InfoMsg; functions: FunctionsMsg; revision: number };

export class CommandSession implements R2Client {
  on: Partial<Handlers> = {};
  private closed = false;
  private originalPath: string | null = null;
  private analyzedBinaries = new Set<string>();
  private citySnapshots = new Map<string, CitySnapshot>();
  private initialCity: CitySnapshot | null = null;
  private hadMultipleCities = false;
  private cityRevision = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private transport: CommandTransport, private target: Target, private startupCommands: string[] = []) {}

  private transaction<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => {
      if (this.closed) throw new Error('Session closed');
      return fn();
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private async json<T>(cmd: string): Promise<T | null> {
    const out = await this.transport.cmd(cmd, 120_000);
    try { return JSON.parse(out) as T; } catch { return null; }
  }

  private async readInfo(target: Target, status?: Handlers['status']): Promise<InfoMsg> {
    status?.('reading headers', 0.08);
    const info = await this.json<BinInfo>('ij');
    const size = target.size || info?.core?.size || 0;
    status?.('mapping sections', 0.12);
    const sections = await this.json<InfoMsg['sections']>('iSj') ?? [];
    status?.('measuring entropy', 0.16);
    const rawEntropy = target.entropy ?? await this.json<unknown>('p=ej 256 @ 0 @e:zoom.in=raw,io.va=false');
    const entropy = validEntropy(rawEntropy) ? rawEntropy : null;
    status?.('harvesting strings', 0.2);
    const strings = sample(await this.json<InfoMsg['strings']>('izj') ?? [], 20000)
      .map(x => ({ ...x, string: x.string?.length > 200 ? x.string.slice(0, 200) + '…' : x.string }));
    const imports = await this.json<InfoMsg['imports']>('iij') ?? [];
    const symbols = sample(await this.json<InfoMsg['symbols']>('isj') ?? [], 3000);
    const entries = await this.json<InfoMsg['entries']>('iej') ?? [];
    return { t: 'info', ...target, size, format: target.format ?? info?.core?.format ?? null,
      info, sections, entropy, strings, imports, symbols, entries };
  }

  private async readFunctions(info: InfoMsg, afl: AflEntry[], status?: Handlers['status']): Promise<FunctionsMsg> {
    status?.('mapping basic blocks', 0.95);
    const blocks = parseBlocks(await this.transport.cmd('afbj @@F', 120_000));
    status?.('tracing cross-references', 0.97);
    const xrefs = await this.json<XrefEntry[]>('axlj') ?? [];
    const graph = buildGraph(afl, blocks, xrefs, new Set(info.strings.map(x => x.vaddr)));
    const seek = parseInt((await this.transport.cmd('s')).trim(), 16);
    status?.('building city', 0.99);
    return { t: 'functions', ...graph, seek: Number.isFinite(seek) ? seek : null };
  }

  private async readFlags(): Promise<NonNullable<InfoMsg['flags']>> {
    const flags = await this.json<NonNullable<InfoMsg['flags']>>('fj');
    return (Array.isArray(flags) ? flags : []).filter(flag => typeof flag.name === 'string' && Number.isSafeInteger(flag.addr));
  }

  private async readCityFiles() {
    const [openFiles, binFiles, addressMaps, seek] = (await this.transport.cmd('oj;obj;omj;s', 120_000)).trim().split('\n');
    const opened = JSON.parse(openFiles) as OpenFile[];
    const objects = JSON.parse(binFiles) as OpenBinary[] | null;
    const maps = JSON.parse(addressMaps) as AddressMap[] | null;
    if (!Array.isArray(opened)) throw new Error('Could not read open files from radare2');
    const files = opened.filter(file => Number.isSafeInteger(file.fd) && file.fd >= 0 && typeof file.uri === 'string' && !file.uri.startsWith('null://'));
    if (!files.length) throw new Error('No open binaries');
    const objectsByFd = new Map((Array.isArray(objects) ? objects : []).map(bin => [bin.iofd, bin]));
    const raisedFile = files.find(file => file.raised);
    const binaries = files.filter(file => objectsByFd.has(file.fd));
    if (!binaries.length) binaries.push(raisedFile ?? files[0]);
    binaries.sort((a, b) => a.fd - b.fd);
    const binaryFds = new Set(binaries.map(file => file.fd));
    const ownedMaps = (Array.isArray(maps) ? maps : []).filter(map => binaryFds.has(map.fd));
    const cities: OpenCity[] = binaries.map(file => {
      const obj = objectsByFd.get(file.fd);
      const path = obj?.name || file.uri;
      const ranges = ownedMaps.filter(map => map.fd === file.fd);
      // Another binary can change ownership by mapping over these addresses.
      const related = ownedMaps.filter(map => map.fd === file.fd || ranges.some(range => map.from <= range.to && map.to >= range.from));
      const key = JSON.stringify([file.fd, obj?.bfid, obj?.addr, path, file.size,
        [...new Set(related.map(({ fd, from, to }) => `${fd}:${from}:${to}`))].sort()]);
      return { ...file, path, bfid: obj?.bfid, key, maps: ranges };
    });
    if (cities.length > 1) this.hadMultipleCities = true;
    const keys = new Set(cities.map(city => city.key));
    for (const key of this.citySnapshots.keys()) if (!keys.has(key)) this.citySnapshots.delete(key);
    for (const key of this.analyzedBinaries) if (!keys.has(key)) this.analyzedBinaries.delete(key);
    const initial = this.initialCity;
    if (initial) {
      this.initialCity = null;
      const city = cities.find(city => city.fd === initial.info.info?.core?.fd && city.path === this.originalPath)
        ?? cities.find(city => city.path === this.originalPath);
      if (city && cities.length === 1) this.citySnapshots.set(city.key, initial);
    }
    // WASM can keep separate I/O and binary descriptors for the same file.
    const raised = cities.find(city => city.raised) ?? cities.find(city => city.uri === raisedFile?.uri);
    return { cities, raised, seek: parseInt(seek, 16) };
  }

  private describeCity(city: OpenCity, functions = this.citySnapshots.get(city.key)?.functions.functions ?? []): NearbyCity {
    const mapSizes = [...new Map(city.maps.map(({ from, to }) => [`${from}:${to}`, to - from + 1])).values()];
    return { fd: city.fd, path: city.path, functions, mapSizes };
  }

  listCities(): Promise<NearbyCity[]> {
    return this.transaction(async () => (await this.readCityFiles()).cities.map(city => this.describeCity(city)));
  }

  async open(_path: string, analysis: Analysis = 'auto') {
    const status = (s: string, p: number) => {
      if (this.closed) throw new Error('Session closed');
      this.on.status?.(s, p);
    };
    await this.transaction(async () => {
      await this.transport.cmd('e scr.color=0;e scr.interactive=false;e scr.utf8=true;e scr.prompt=false;e bin.aslr=true');
      if (this.startupCommands.length) {
        status('running startup commands', 0.04);
        for (const command of this.startupCommands) await this.transport.cmd(command, 10 * 60_000);
      }
      const info = await this.readInfo(this.target, status);
      this.originalPath = info.info?.core?.file ?? this.target.path;
      info.flags = await this.readFlags();
      status('headers ready', 0.25);
      this.on.info?.(info);
      const command = analysis === 'auto' ? (info.size <= 4 * 1024 * 1024 ? 'aaa' : 'aa') : analysis;
      if (command !== 'none') {
        status(`analysis :: ${command}`, 0.3);
        await this.transport.cmd(command, 10 * 60_000);
      }
      status('enumerating functions', 0.94);
      const afl = await this.json<AflEntry[]>('aflj') ?? [];
      const functions = await this.readFunctions(info, afl, status);
      this.initialCity = { info, functions, revision: this.cityRevision };
      this.on.functions?.(functions);
      status('online', 1);
    });
  }

  private async closeCity(city: OpenCity) {
    const fd = city.fd;
    const stillOpen = async () => {
      const files = await this.json<OpenFile[]>('oj');
      if (!Array.isArray(files)) throw new Error('Could not verify closed file');
      return files.some(f => f.fd === fd);
    };
    await this.transport.cmd(`o-${fd}`);
    if (await stillOpen()) {
      // r2 auto-mounts universal Mach-O slices at /bin, pinning their descriptor.
      const mounts = await this.json<{ mountpoints: { path: string; plugin: string }[] }>('mj');
      if (mounts?.mountpoints?.some(m => m.path === '/bin' && m.plugin === 'fatmacho')) {
        await this.transport.cmd(`m-/bin;o-${fd}`);
      }
      if (await stillOpen()) throw new Error(`Could not close ${city.path}`);
    }
    // Some r2 versions keep a binary object after closing its I/O descriptor.
    if (city.bfid !== undefined && (await this.json<OpenBinary[]>('obj'))?.some(b => b.iofd === fd && b.bfid === city.bfid)) {
      await this.transport.cmd(`ob-${city.bfid}`);
    }
    this.citySnapshots.delete(city.key);
    this.analyzedBinaries.delete(city.key);
    if (city.path === this.originalPath) this.originalPath = null;
  }

  refreshCities(selection: CitySelection, current: CityIdentity): Promise<CityRefresh | null> {
    return this.transaction(async () => {
      let files = await this.readCityFiles();
      const { raised, seek } = files;
      const previous = files.cities.find(city => city.fd === current.fd && city.path === current.path)
        ?? files.cities.find(city => city.path === current.path);
      if (selection === 'close') {
        if (!previous || (current.fd !== undefined && current.fd !== previous.fd)) throw new Error('That binary is no longer open');
        if (files.cities.length === 1) {
          this.close();
          return null;
        }
      }
      const parked = raised && this.citySnapshots.get(raised.key);
      if (parked && Number.isSafeInteger(seek) && this.ownsAddress(files.cities, seek, raised.fd)) parked.functions.seek = seek;
      let added: OpenCity | undefined;
      try {
        let selected: OpenCity | undefined;
        if (typeof selection === 'object' && 'add' in selection) {
          const path = selection.add;
          const matches = (city: OpenCity) => city.path === path || city.uri === path;
          selected = files.cities.find(matches);
          if (!selected) {
            // Pass the resolved filename as one literal argument, including spaces and punctuation.
            const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(path)));
            await this.transport.cmd(`o base64:${encoded}`, 120_000);
            files = await this.readCityFiles();
            selected = files.cities.find(matches);
            if (!selected) throw new Error(`Could not open ${path}`);
            added = selected;
          }
        } else if (typeof selection === 'object') {
          selected = files.cities.find(city => city.fd === selection.fd && city.path === selection.path);
        } else {
          const step = selection === 'close' ? 1 : selection;
          const { cities } = files;
          selected = previous ? cities[(cities.indexOf(previous) + step + cities.length) % cities.length] : raised ?? cities[0];
        }
        if (!selected) throw new Error('That binary is no longer open');
        // Prepare the replacement first. A failed switch must leave the current file open.
        const result = await this.loadCity(files, selected, previous);
        if (selection === 'close' && previous) {
          await this.closeCity(previous);
          result.neighbors = result.neighbors.filter(city => city.fd !== previous.fd);
        }
        return result;
      } catch (error) {
        const restore = raised ?? previous;
        if (restore?.bfid !== undefined) {
          await this.transport.cmd(`op ${restore.fd}`).catch(() => {});
          if (Number.isSafeInteger(seek)) await this.transport.cmd(`s ${seek}`).catch(() => {});
        }
        if (added) await this.closeCity(added).catch(() => {});
        throw error;
      }
    });
  }

  private ownsAddress(cities: OpenCity[], addr: number, fd: number) {
    // r2 can retain functions of a closed binary after only one file remains.
    if (!this.hadMultipleCities) return true;
    const contains = (city: OpenCity) => city.maps.some(map => addr >= map.from && addr <= map.to);
    return cities.some(city => city.fd === fd && contains(city)) && !cities.some(city => city.fd !== fd && contains(city));
  }

  private async loadCity({ cities, raised, seek: oldSeek }: CityFiles, selected: OpenCity, previous?: OpenCity) {
    const path = selected.path;
    const switching = selected !== raised && selected.bfid !== undefined;
    const belongsTo = (addr: number, fd: number) => this.ownsAddress(cities, addr, fd);
    const result = (info: InfoMsg, functions: FunctionsMsg, afl?: AflEntry[]): CityRefresh => ({
      fd: selected.fd, previousFd: previous?.fd, info, functions,
      neighbors: cities.filter(city => city !== selected).map(city => this.describeCity(city, afl
        ? describeFunctions(afl.filter(fn => belongsTo(fn.addr, city.fd))) : undefined)),
    });
    const cached = this.citySnapshots.get(selected.key);
    if (cities.length > 1 && cached?.revision === this.cityRevision) {
      const seek = !switching && Number.isSafeInteger(oldSeek) && belongsTo(oldSeek, selected.fd) ? oldSeek : cached.functions.seek;
      const commands = [];
      if (switching) commands.push(`op ${selected.fd}`);
      if (seek !== null && (switching || seek !== oldSeek)) commands.push(`s ${seek}`);
      if (commands.length) await this.transport.cmd(commands.join(';'));
      return result(cached.info, { ...cached.functions, seek });
    }
    if (switching) await this.transport.cmd(`op ${selected.fd}`);
    const original = path === this.target.path || (this.target.entropy && path === this.originalPath);
    const target: Target = original ? { ...this.target, size: selected.size }
      : { path, size: selected.size, hash: '' };
    const info = await this.readInfo(target);
    if (switching && info.info?.core?.fd !== undefined && info.info.core.fd !== selected.fd) {
      throw new Error(`Could not select ${selected.uri}`);
    }

    // Analysis and flags are shared by address in r2. Only attribute addresses owned by one binary.
    let afl = await this.json<AflEntry[]>('aflj') ?? [];
    const hasCode = info.sections.some(section => section.perm?.includes('x') && belongsTo(section.vaddr, selected.fd));
    if (cities.length > 1 && path !== this.originalPath && hasCode && !this.analyzedBinaries.has(selected.key)) {
      if (!afl.some(fn => belongsTo(fn.addr, selected.fd) && !/^(?:sym\.)?imp\./.test(fn.name))) {
        const analysis = info.size <= 4 * 1024 * 1024 ? 'aaa' : 'aa';
        await this.transport.cmd(`${analysis} @e:anal.in=bin.sections.x`, 10 * 60_000);
        afl = await this.json<AflEntry[]>('aflj') ?? [];
      }
      this.analyzedBinaries.add(selected.key);
    }
    info.flags = (await this.readFlags()).filter(flag => belongsTo(flag.addr, selected.fd));
    const functions = await this.readFunctions(info, afl.filter(fn => belongsTo(fn.addr, selected.fd)));
    if (cities.length > 1 && (functions.seek === null || !belongsTo(functions.seek, selected.fd))) {
      functions.seek = info.entries.find(entry => belongsTo(entry.vaddr, selected.fd))?.vaddr
        ?? functions.functions.find(fn => !fn.imp)?.addr ?? null;
      if (functions.seek !== null) await this.transport.cmd(`s ${functions.seek}`);
    }
    this.citySnapshots.set(selected.key, { info, functions, revision: this.cityRevision });
    return result(info, functions, afl);
  }

  query<T = unknown>(cmd: string): Promise<T | null> { return this.transaction(() => this.json<T>(cmd)); }
  fn(addr: number): Promise<FnGraph | null> {
    return this.transaction(async () => (await this.json<FnGraph[]>(`agfj @ ${Number(addr)}`))?.[0] ?? null);
  }
  blockSummary(addr: number): Promise<string> {
    return this.transaction(async () => clipped(await this.transport.cmd(`pdsb @ ${Number(addr)} @e:scr.color=0`)));
  }
  functionSummary(addr: number): Promise<string> {
    return this.transaction(async () => clipped(await this.transport.cmd(`pdsf @ ${Number(addr)} @e:scr.color=0`)));
  }
  inspect(addr: number): Promise<InspectMsg> {
    return this.transaction(async () => {
      const a = Number(addr);
      const info = await this.json<unknown[]>(`afij @ ${a}`);
      const vars = await this.json<InspectMsg['vars']>(`afvj @ ${a}`);
      const dis = await this.json<{ ops?: InspectMsg['ops'] }>(`pdfj @ ${a}`);
      return { info: info?.[0] as InspectMsg['info'] ?? null, vars, ops: dis?.ops ?? [] };
    });
  }
  pdc(addr: number): Promise<string> {
    return this.transaction(async () => clipped(await this.transport.cmd(`pdc @ ${Number(addr)}`, 60_000)));
  }
  cmd(cmd: string, cols?: number): Promise<OutMsg> {
    return this.transaction(async () => {
      const c = cmd.replace(/[\r\n]+/g, ' ').trim();
      const visual = /^V?V$/.test(c);
      if (/^(q|V|!|=!|#!)/.test(c) && !visual)
        return { t: 'out', id: 0, text: `[r3] '${c.split(' ')[0]}' is disabled in the 3D shell\n`, seek: null, err: true };
      let text: string;
      await this.transport.cmd(`e scr.color=3;e scr.cols=${Math.max(40, Math.min(300, (cols ?? 120) | 0))}`);
      try {
        // Shell submissions can edit analysis and flags. Internal seeks and polling keep the snapshots hot.
        if (cols !== undefined && !visual) this.cityRevision++;
        text = visual ? '' : await this.transport.cmd(c, 60_000);
      }
      finally { await this.transport.cmd('e scr.color=0'); }
      const seek = parseInt((await this.transport.cmd('s')).trim(), 16);
      return { t: 'out', id: 0, text: clipped(text), seek: Number.isFinite(seek) ? seek : null };
    });
  }
  close() { this.closed = true; this.on = {}; this.transport.close(); }
}
