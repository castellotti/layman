import { closeSync, fstatSync, openSync, readSync } from 'fs';

/**
 * Reads the rows of a damaged SQLite file page by page, without SQLite.
 *
 * SQL reaches a row only through its table's tree, so one lost inner page hides the thousand rows
 * below it, and with a lost first page the file does not open at all. The rows themselves lie in leaf
 * pages that say what they are, so this walks each tree as far as it goes and then looks through every
 * page nothing led to. On a real 735 MB database damaged in eleven ways it read at least as much as
 * `sqlite3 .recover`, which leaves rows without a tree in a table of their own.
 *
 * File format: https://www.sqlite.org/fileformat2.html. Only for a copy, in a process of its own:
 * closing a plain handle on the live file would drop this process's POSIX locks on it.
 */

export type Value = null | bigint | number | string | Buffer;

export interface Column {
  name: string;
  type: string;
  notnull: boolean;
  pk: boolean;
  /** As SQL, for a row written before the column was added. */
  dflt: string | null;
}

export interface TableShape {
  name: string;
  columns: Column[];
  /** The column that is the rowid (`INTEGER PRIMARY KEY`), or -1. */
  alias: number;
}

/** Rowids that could not be read, both ends included. */
export type Range = [bigint, bigint];

export interface TableRead {
  /** Part of its tree could not be followed, or a row on it not read. */
  broken: boolean;
  /** Where rows may be missing. Rows found later without the tree may lie in them. */
  gaps: Range[];
}

export interface Salvage {
  tables: Map<string, TableRead>;
  /** Rows of pages that fit no table, or more than one. */
  unplaced: number;
}

export interface SalvageOptions {
  tables: TableShape[];
  /** Each table's first page, or null when the schema could not be read. */
  roots: ReadonlyMap<string, number> | null;
  /**
   * False when the row is refused, as unusable: it then counts as not read.
   * @param stray found on a page that nothing led to, so it may be one that was deleted.
   */
  onRow: (table: TableShape, rowid: bigint, values: Value[], stray: boolean) => boolean;
  /**
   * A page that fits several tables, which happens only without a schema. The rows are kept by the
   * caller, who may know better once everything is read.
   */
  onAmbiguous?: (tables: TableShape[], rows: Array<{ rowid: bigint; values: Value[] }>) => void;
  onProgress?: (done: number) => void;
}

const MIN_ROWID = -(1n << 63n);
const MAX_ROWID = (1n << 63n) - 1n;
const LEAF = 13;
const INNER = 5;
const CHUNK_PAGES = 512;
const MAGIC = 'SQLite format 3\0';

/** A varint at `p`, and where it ends; null past the end of the buffer. Sizes and types fit a number. */
function varint(b: Buffer, p: number): [bigint | number, number] | null {
  let v = 0;
  for (let i = 0; i < 7; i++) {
    const c = b[p + i];
    if (c === undefined) return null;
    v = v * 128 + (c & 127);
    if (c < 128) return [v, p + i + 1];
  }
  let x = BigInt(v);
  for (let i = 7; i < 9; i++) {
    const c = b[p + i];
    if (c === undefined) return null;
    if (i === 8) return [BigInt.asIntN(64, (x << 8n) | BigInt(c)), p + 9];
    x = (x << 7n) | BigInt(c & 127);
    if (c < 128) return [BigInt.asIntN(64, x), p + i + 1];
  }
  return null;
}

const FIXED_SIZES = [0, 1, 2, 3, 4, 6, 8, 8, 0, 0];

/** The values of a record, or null when it does not add up to exactly its size. */
function parseRecord(b: Buffer): Value[] | null {
  const head = varint(b, 0);
  if (!head || typeof head[0] !== 'number' || head[0] < 1 || head[0] > b.length) return null;
  const end = head[0];
  let p = head[1];
  let at = end;
  const values: Value[] = [];
  while (p < end) {
    const t = varint(b, p);
    if (!t || typeof t[0] !== 'number') return null;
    const type = t[0];
    p = t[1];
    if (type === 10 || type === 11) return null;
    const size = type < 10 ? FIXED_SIZES[type] : Math.floor((type - 12) / 2);
    if (at + size > b.length) return null;
    if (type === 0) values.push(null);
    else if (type <= 5) values.push(BigInt(b.readIntBE(at, size)));
    else if (type === 6) values.push(b.readBigInt64BE(at));
    else if (type === 7) values.push(b.readDoubleBE(at));
    else if (type === 8) values.push(0n);
    else if (type === 9) values.push(1n);
    else if (type % 2 === 1) values.push(b.toString('utf8', at, at + size));
    else values.push(Buffer.from(b.subarray(at, at + size)));
    at += size;
  }
  return p === end && at === b.length ? values : null;
}

/** A default as a value. Layman's own are numbers and plain strings. */
function defaultOf(sql: string | null): Value {
  if (sql === null || /^null$/i.test(sql)) return null;
  if (/^-?\d+$/.test(sql)) return BigInt(sql);
  const quoted = /^'(.*)'$/s.exec(sql);
  return quoted ? quoted[1].replace(/''/g, "'") : null;
}

const isInteger = (c: Column) => /INT/i.test(c.type);

/** Whether a row can be one of this table's: how many columns, of which kinds, and which may be null. */
function fits(t: TableShape, values: Value[]): boolean {
  if (values.length > t.columns.length) return false;
  return t.columns.every((c, i) => {
    // Added later: a row from before has it only by its default.
    if (i >= values.length) return !c.notnull || c.dflt !== null;
    const v = values[i];
    if (i === t.alias) return v === null;
    if (v === null) return !c.notnull && !c.pk;
    // A fraction stays a fraction in an INTEGER column.
    return isInteger(c) ? typeof v === 'bigint' || typeof v === 'number' : typeof v === 'string';
  });
}

class PageFile {
  readonly pageSize: number;
  readonly pages: number;
  /** How many there were before the file was cut short, when its header can be believed. */
  readonly pagesOnce: number;
  /** Bytes of each page that are SQLite's to use: the rest is reserved (Apple's SQLite reserves 12). */
  usable: number;
  /** Null when the first page is lost. */
  readonly header: Buffer | null;

  constructor(private readonly fd: number) {
    const head = Buffer.alloc(100);
    readSync(fd, head, 0, 100, 0);
    const known = head.toString('latin1', 0, 16) === MAGIC;
    const size = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
    const sound = known && size >= 512 && (size & (size - 1)) === 0 && size - head[20] >= 480;
    this.header = sound ? head : null;
    this.pageSize = sound ? size : 4096;
    this.pages = Math.floor(fstatSync(fd).size / this.pageSize);
    // SQLite itself believes the size only when these two counters agree.
    this.pagesOnce = Math.max(this.pages, sound && head.readUInt32BE(24) === head.readUInt32BE(92) ? head.readUInt32BE(28) : 0);
    this.usable = this.pageSize - (sound ? head[20] : 0);
    if (!sound) this.usable = this.measureUsable();
  }

  read(n: number): Buffer {
    const b = Buffer.allocUnsafe(this.pageSize);
    return readSync(this.fd, b, 0, this.pageSize, (n - 1) * this.pageSize) === this.pageSize ? b : Buffer.alloc(this.pageSize);
  }

  /** Several pages at once, from page `first`. */
  readInto(b: Buffer, first: number): number {
    return Math.floor(readSync(this.fd, b, 0, b.length, (first - 1) * this.pageSize) / this.pageSize);
  }

  /** The first row put on a page ends where its usable part does, so over many pages the furthest end is that. */
  private measureUsable(): number {
    let furthest = 0;
    const samples = Math.min(this.pages, 2000);
    for (let i = 0; i < samples; i++) {
      const b = this.read(1 + Math.floor((i * this.pages) / samples));
      if (b[0] !== LEAF) continue;
      const cells = Math.min(b.readUInt16BE(3), (this.pageSize - 8) >> 1);
      for (let c = 0; c < cells; c++) {
        const size = varint(b, b.readUInt16BE(8 + 2 * c));
        const rowid = size && varint(b, size[1]);
        if (!rowid || typeof size[0] !== 'number') continue;
        const end = rowid[1] + size[0];
        if (end > furthest && end <= this.pageSize && parseRecord(b.subarray(rowid[1], end))) furthest = end;
      }
    }
    return furthest > this.pageSize - 256 ? furthest : this.pageSize;
  }
}

interface Leaf {
  rows: Array<{ rowid: bigint; values: Value[] }>;
  /** Rowids whose row could not be read. */
  lost: bigint[];
  /** A cell that does not even give its rowid. */
  unknown: boolean;
}

/** The rows of a leaf page, or null when it is not one. */
function readLeaf(file: PageFile, b: Buffer, head = 0): Leaf | null {
  if (b[head] !== LEAF) return null;
  const cells = b.readUInt16BE(head + 3);
  const cellsAt = head + 8 + 2 * cells;
  if (cellsAt > file.usable) return null;
  const leaf: Leaf = { rows: [], lost: [], unknown: false };
  const maxLocal = file.usable - 35;
  const minLocal = Math.floor(((file.usable - 12) * 32) / 255) - 23;
  const perPage = file.usable - 4;
  for (let i = 0; i < cells; i++) {
    const at = b.readUInt16BE(head + 8 + 2 * i);
    const size = at >= cellsAt && at < file.usable ? varint(b, at) : null;
    const id = size && varint(b, size[1]);
    if (!id || typeof size[0] !== 'number' || size[0] > file.pages * file.pageSize) {
      leaf.unknown = true;
      continue;
    }
    const rowid = BigInt(id[0]);
    const total = size[0];
    let local = total;
    if (total > maxLocal) {
      local = minLocal + ((total - minLocal) % perPage);
      if (local > maxLocal) local = minLocal;
    }
    const end = id[1] + local;
    let values: Value[] | null = null;
    if (local === total && end <= file.usable) values = parseRecord(b.subarray(id[1], end));
    else if (local < total && end + 4 <= file.usable) {
      const parts = [b.subarray(id[1], end)];
      let left = total - local;
      let next = b.readUInt32BE(end);
      while (left > 0 && next > 1 && next <= file.pages) {
        const page = file.read(next);
        const take = Math.min(left, perPage);
        parts.push(page.subarray(4, 4 + take));
        left -= take;
        next = page.readUInt32BE(0);
      }
      // A chain that goes on past its row is another row's by now.
      if (left === 0 && next === 0) values = parseRecord(Buffer.concat(parts, total));
    }
    if (values) leaf.rows.push({ rowid, values });
    else leaf.lost.push(rowid);
  }
  return leaf;
}

/** A page of the list of free pages: the next one, a count, and that many different page numbers. */
function trunkOf(file: PageFile, b: Buffer): { next: number; free: number[] } | null {
  const next = b.readUInt32BE(0);
  const count = b.readUInt32BE(4);
  if (next > file.pagesOnce || count > file.usable / 4 - 2) return null;
  const free: number[] = [];
  for (let i = 0; i < count; i++) {
    const page = b.readUInt32BE(8 + 4 * i);
    if (page < 2 || page > file.pagesOnce) return null;
    free.push(page);
  }
  return new Set(free).size === free.length ? { next, free } : null;
}

/** Pages SQLite is no longer using. They keep the rows that were deleted, which must not come back. */
function freePages(file: PageFile): Uint8Array {
  const free = new Uint8Array(file.pages + 1);
  const take = (n: number, trunk: { free: number[] }) => {
    free[n] = 1;
    for (const page of trunk.free) if (page <= file.pages) free[page] = 1;
  };
  let n = file.header?.readUInt32BE(32) ?? 0;
  while (n > 1 && n <= file.pages && !free[n]) {
    const trunk = trunkOf(file, file.read(n));
    if (!trunk) break;
    take(n, trunk);
    n = trunk.next;
  }
  if (file.header && n === 0) return free;
  // The list is lost or cut: its other pages are known by their shape.
  for (let p = 2; p <= file.pages; p++) {
    const trunk = free[p] ? null : trunkOf(file, file.read(p));
    if (trunk && trunk.free.length > 0) take(p, trunk);
  }
  return free;
}

export function salvage(path: string, { tables, roots, onRow, onAmbiguous, onProgress }: SalvageOptions): Salvage {
  const fd = openSync(path, 'r');
  try {
    const file = new PageFile(fd);
    const used = new Uint8Array(file.pages + 1);
    const free = freePages(file);
    const result: Salvage = { tables: new Map(), unplaced: 0 };
    let seen = 0;
    const progress = (pages: number) => {
      if (Math.floor((seen + pages) / 4096) > Math.floor(seen / 4096)) onProgress?.(Math.min(1, (seen + pages) / file.pages));
      seen += pages;
    };

    const give = (t: TableShape, rowid: bigint, values: Value[], stray = false): boolean => {
      if (values.length > t.columns.length) return false;
      const row = values.slice();
      for (let i = row.length; i < t.columns.length; i++) row.push(defaultOf(t.columns[i].dflt));
      if (t.alias >= 0) row[t.alias] = rowid;
      return onRow(t, rowid, row, stray);
    };
    /** Another table's page, written over one of this table's. Only when none of its rows can be this one's. */
    const foreign = (t: TableShape, { rows }: Leaf) => rows.length > 0 && !rows.some((r) => fits(t, r.values))
      && tables.some((o) => rows.every((r) => fits(o, r.values)));

    for (const t of tables) {
      const read: TableRead = { broken: false, gaps: [] };
      result.tables.set(t.name, read);
      const root = roots?.get(t.name);
      if (root === undefined) {
        read.broken = true;
        read.gaps.push([MIN_ROWID, MAX_ROWID]);
        continue;
      }
      // In rowid order, so that what lies between two readable pages is known.
      const queue: number[] = [root];
      // Not in `used`: with an inner page written over another, two tables lead to the same ones.
      const inner = new Set<number>();
      let last = MIN_ROWID;
      let missing = false;
      const lose = (from: bigint, to: bigint) => {
        read.broken = true;
        if (from <= to) read.gaps.push([from, to]);
      };
      while (queue.length > 0) {
        const n = queue.pop()!;
        // The tree is believed before the list of free pages, which may be the damaged part.
        const page = n >= 1 && n <= file.pages && !used[n] && !inner.has(n) ? file.read(n) : null;
        const head = n === 1 ? 100 : 0;
        if (page?.[head] === INNER) {
          const cells = page.readUInt16BE(head + 3);
          const children: number[] = [];
          for (let i = 0; i < cells && head + 14 + 2 * i <= file.usable; i++) {
            const at = page.readUInt16BE(head + 12 + 2 * i);
            children.push(at + 4 <= file.usable ? page.readUInt32BE(at) : 0);
          }
          children.push(page.readUInt32BE(head + 8));
          inner.add(n);
          for (const c of children.reverse()) queue.push(c);
          continue;
        }
        const leaf = page && readLeaf(file, page, head);
        if (!leaf || foreign(t, leaf)) {
          missing = true;
          read.broken = true;
          continue;
        }
        used[n] = 1;
        progress(1);
        const refused: bigint[] = [];
        for (const { rowid, values } of leaf.rows) if (!give(t, rowid, values)) refused.push(rowid);
        for (const id of [...leaf.lost, ...refused]) lose(id, id);
        if (leaf.rows.length + leaf.lost.length === 0) {
          missing ||= leaf.unknown;
          continue;
        }
        const ids = [...leaf.rows.map((r) => r.rowid), ...leaf.lost];
        const [min, max] = ids.reduce(([lo, hi], id) => [id < lo ? id : lo, id > hi ? id : hi], [ids[0], ids[0]]);
        if (missing || leaf.unknown) lose(last === MIN_ROWID ? last : last + 1n, leaf.unknown ? max : min - 1n);
        // A cell that cannot be read may also have been the page's last.
        missing = leaf.unknown;
        if (max > last) last = max;
      }
      if (missing) lose(last === MIN_ROWID ? last : last + 1n, MAX_ROWID);
    }

    const broken = tables.filter((t) => result.tables.get(t.name)!.broken);
    if (broken.length > 0) {
      const chunk = Buffer.allocUnsafe(CHUNK_PAGES * file.pageSize);
      for (let first = 1; first <= file.pages; first += CHUNK_PAGES) {
        const got = file.readInto(chunk, first);
        for (let i = 0; i < got; i++) {
          const n = first + i;
          const at = i * file.pageSize;
          // An overflow page starts with a page number, whose first byte is 13 only in a file of 800 GB.
          if (n === 1 || used[n] || free[n] || chunk[at] !== LEAF) continue;
          const leaf = readLeaf(file, chunk.subarray(at, at + file.pageSize));
          if (!leaf || leaf.rows.length === 0) continue;
          progress(1);
          let candidates = broken.filter((t) => leaf.rows.every((r) => fits(t, r.values)));
          // A row is shorter than its table only when it is older than the last column.
          const exact = candidates.filter((t) => leaf.rows.some((r) => r.values.length === t.columns.length));
          if (exact.length > 0) candidates = exact;
          if (candidates.length === 1) for (const { rowid, values } of leaf.rows) give(candidates[0], rowid, values, true);
          else if (candidates.length > 1 && onAmbiguous) onAmbiguous(candidates, leaf.rows);
          else result.unplaced += leaf.rows.length;
        }
      }
    }
    onProgress?.(1);
    return result;
  } finally {
    closeSync(fd);
  }
}
