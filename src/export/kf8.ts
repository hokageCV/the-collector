// Standalone KF8 (BOOKMOBI). All offsets are byte offsets, all integers big-endian.
const encoder = new TextEncoder();
const utf8 = (s: string) => encoder.encode(s);
type Bytes = Uint8Array<ArrayBuffer>;
const bytes = (...values: number[]) => new Uint8Array(values);
const short = (n: number) => bytes(n >>> 8, n);
function words(...values: number[]): Bytes {
  const data = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((v, i) => data.setUint32(i * 4, v));
  return new Uint8Array(data.buffer);
}
function join(parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}
const align = (data: Bytes) => join([data, new Uint8Array((-data.length) & 3)]);
// MOBI variable-length integers mark the final group of seven bits.
function vint(n: number): Bytes {
  const groups = [128 | (n & 127)];
  while ((n >>>= 7)) groups.unshift(n & 127);
  return bytes(...groups);
}

interface Entry { key: string; values: number[] }
// Each TAGX tuple specifies field id, arity and mask in the entry control byte.
// A -1 entry value references the corresponding label in the CNCX string pool.
function index(tags: number[][], control: number, rows: Entry[], labels: string[] = []): Bytes[] {
  const strings: Bytes[] = [];
  let size = 0;
  const offsets = labels.map(label => {
    const text = utf8(label), length = vint(text.length);
    strings.push(length, text);
    const offset = size;
    size += length.length + text.length;
    return offset;
  });
  const fields = tags.map(([id, count, mask]) => bytes(id, count, mask, 0));
  const tagx = join([utf8('TAGX'), words(16 + fields.length * 4, 1), ...fields, words(1)]);
  const keys = rows.map(({ key }) => join([bytes(key.length), utf8(key)]));
  const entries: Bytes[] = [], positions: Bytes[] = [];
  let cursor = 192;
  rows.forEach(({ values }, i) => {
    const entry = join([keys[i], bytes(control), ...values.map(v => vint(v === -1 ? offsets[i] : v))]);
    positions.push(short(cursor));
    entries.push(entry);
    cursor += entry.length;
  });
  // One data record and at most one CNCX string pool per index.
  if (cursor > 65532 || size > 65532) throw new Error('Too many chapters or long titles. Export a smaller collection.');
  const data = align(join(entries));
  const last = align(join([keys[keys.length - 1], short(rows.length)]));
  const header = new Uint8Array(192);
  header.set(utf8('INDX'));
  header.set(words(192, 0, 0, 2, 192 + tagx.length + last.length, 1, 65001, -1, rows.length), 4);
  header.set(words(Number(size > 0)), 52);
  header.set(words(192), 180);
  const block = new Uint8Array(192);
  block.set(utf8('INDX'));
  block.set(words(192, 0, 1, 0, 192 + data.length, rows.length, -1, -1), 4);
  const records = [
    align(join([header, tagx, last, utf8('IDXT'), short(192 + tagx.length)])),
    align(join([block, data, utf8('IDXT'), ...positions])),
  ];
  if (size) records.push(align(join(strings)));
  return records;
}

function database(records: Bytes[]): Blob {
  if (records.length > 65535) throw new Error('Book exceeds the Palm database record limit');
  const header = new Uint8Array(78);
  const now = Math.floor(Date.now() / 1000) + 2082844800; // Palm epoch: 1904
  header.set(utf8('My Reading List'));
  header.set(words(now, now), 36);
  header.set(utf8('BOOKMOBI'), 60);
  header.set(words(2 * records.length + 1), 68);
  header.set(short(records.length), 76);
  let offset = 80 + 8 * records.length;
  const directory = records.map((record, i) => {
    const entry = words(offset, 2 * i);
    offset += record.length;
    return entry;
  });
  if (offset > 0xffffffff) throw new Error('Book exceeds the 4 GiB file size limit');
  return new Blob([header, ...directory, short(0), ...records], { type: 'application/vnd.amazon.mobi8-ebook' });
}

export const kindleId = (n: number) => n.toString(32).toUpperCase().padStart(4, '0');
interface Chapter { title: string; markup: string }

// Chapter zero is the visible contents page. Each chapter gets one XHTML
// skeleton and one body fragment. Resource zero is the cover.
export function writeKf8(title: string, chapters: Chapter[], css: string, resources: Bytes[]): Blob {
  const fragments: Entry[] = [], skeletons: Entry[] = [], selectors: string[] = [];
  const starts: number[] = [], parts: Bytes[] = [];
  let position = 0;
  chapters.forEach(({ markup }, i) => {
    const aid = kindleId(i * 1_000_000);
    const head = utf8(`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Reading List</title><link rel="stylesheet" type="text/css" href="kindle:flow:0001?mime=text/css"/></head><body aid="${aid}">`);
    const tail = utf8('</body></html>');
    const body = utf8(markup);
    const length = head.length + tail.length;
    starts.push(position + head.length);
    selectors.push(`P-//*[@aid='${aid}']`);
    fragments.push({ key: String(position + head.length).padStart(10, '0'), values: [-1, i, i, 0, body.length] });
    skeletons.push({ key: `SKEL${String(i).padStart(10, '0')}`, values: [1, 1, position, length, position, length] });
    parts.push(head, tail, body);
    position += length + body.length;
  });
  const text = join([...parts, utf8(css)]);
  const titles = chapters.slice(1).map(c => c.title);
  const toc = titles.map((_, i) => ({
    key: i.toString(16).padStart(4, '0'),
    values: [starts[i + 1], (starts[i + 2] ?? position) - starts[i + 1], -1, 0, i + 1, 0],
  }));
  const records: Bytes[] = [bytes()];
  let first = 0;
  for (let p = 0; p < text.length; p += 4096) {
    const end = Math.min(p + 4096, text.length);
    // Duplicate continuation bytes at UTF-8 boundaries, then append the flat
    // chapter index range touching this record (trailing byte sequence).
    let next = end;
    while ((text[next] & 192) === 128) next++;
    while (first < toc.length && (starts[first + 2] ?? position) <= p) first++;
    let count = 0;
    while (first + count < toc.length && starts[first + count + 1] < end) count++;
    const trailer: Bytes[] = [];
    if (count) {
      const [s, len] = toc[first].values;
      const spans = s < p && s + len > end;
      trailer.push(vint(first * 8 + 2 + (count > 1 ? 4 : spans ? 1 : 0)), vint(8));
      if (count > 1) trailer.push(bytes(count));
      else if (spans) trailer.push(vint(0));
    }
    const tbs = join(trailer);
    records.push(join([text.subarray(p, next), bytes(next - end), tbs, bytes(129 + tbs.length)]));
  }
  const textCount = records.length - 1;
  const padding = (-text.length) & 3;
  if (padding) records.push(new Uint8Array(padding));
  const fragmentIndex = records.length;
  records.push(...index([[2,1,1],[3,1,2],[4,1,4],[6,2,8]], 15, fragments, selectors));
  const skeletonIndex = records.length;
  records.push(...index([[1,1,3],[6,2,12]], 10, skeletons));
  const guideIndex = records.length;
  records.push(...index([[1,1,1],[6,2,2]], 3, [{ key: 'toc', values: [0,0,0] }], ['Contents']));
  const tocIndex = records.length;
  // NCX: start, byte length, title offset, depth, fragment id + offset.
  records.push(...index([[1,1,1],[2,1,2],[3,1,4],[4,1,8],[6,2,16]], 31, toc, titles));
  const imageIndex = records.length;
  records.push(...resources);
  const fdst = records.length;
  records.push(join([utf8('FDST'), words(12, 2, 0, position, position, text.length)]));
  records.push(join([utf8('FLIS'), words(8, 0x410000, 0, -1, 0x10003, 3, 1, -1)]));
  records.push(join([utf8('FCIS'), words(20, 16, 2, 0, text.length, 0, 40, 0, 40, 8, 0x10001, 0)]));
  records.push(bytes(0xe9, 0x8e, 13, 10));

  const name = utf8(title);
  const metadata: [number, Bytes][] = [
    [503, name], [524, utf8('en')], [100, utf8('Various')], [113, utf8(crypto.randomUUID())],
    [501, utf8('EBOK')], [106, utf8(new Date().toISOString())], [201, words(0)],
    [203, words(0)], [125, words(resources.length)], [528, utf8('true')],
  ];
  const entries = join(metadata.flatMap(([id, value]) => [words(id, value.length + 8), value]));
  const exth = align(join([utf8('EXTH'), words(entries.length + 12, metadata.length), entries]));
  const header = new Uint8Array(280);
  header.set(words(0x10000, text.length, textCount * 65536 + 4096)); // uncompressed PalmDOC
  header.set(utf8('MOBI'), 16);
  header.set(words(264, 2, 65001, crypto.getRandomValues(new Uint32Array(1))[0], 8), 20);
  header.fill(255, 40, 80);
  header.set(words(fragmentIndex, header.length + exth.length, name.length, 9, 0, 0, 8, imageIndex), 80);
  header.set(words(0x50), 128); // EXTH and standalone KF8
  header.set(words(-1, -1), 164);
  header.set(words(fdst, 2, fdst + 2, 1, fdst + 1, 1), 192);
  header.set(words(-1, 0, -1, -1, 3, tocIndex, fragmentIndex, skeletonIndex, -1, guideIndex, -1, 0, -1), 224);
  records[0] = align(join([header, exth, name, new Uint8Array(8194)]));
  return database(records);
}
