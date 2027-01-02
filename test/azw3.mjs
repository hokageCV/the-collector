// Run after build. --compare also uses an installed Calibre as an independent reader and writer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { unzipSync } from 'fflate';

const dir = await mkdtemp(join(tmpdir(), 'collector-kf8-'));
try {
  await build({ entryPoints: ['src/export/azw3.ts', 'src/export/build-bundle.ts', 'src/export/kf8.ts', 'src/export/kf8-chapter.ts'], bundle: true,
    format: 'esm', loader: { '.css': 'text' }, outdir: dir, outExtension: { '.js': '.mjs' } });
  const { buildAzw3 } = await import(join(dir, 'azw3.mjs'));
  const { buildExport } = await import(join(dir, 'build-bundle.mjs'));
  const script = await readFile('dist/content-script.js', 'utf8');
  const png = await readFile('src/icons/icon-128.png');
  const articles = [];
  for (const slug of (await readdir('test/cases')).sort()) {
    const base = `test/cases/${slug}`;
    const { source: url = 'https://example.org/' } = JSON.parse(await readFile(`${base}/case.json`));
    const { window } = new JSDOM(await readFile(`${base}/page.html`, 'utf8'), { url, runScripts: 'outside-only' });
    window.chrome = { runtime: { onMessage: { addListener() {} } } };
    window.eval(script);
    const article = window.__theCollectorExtract({});
    assert.ok(article.ok, slug);
    const body = window.document.createElement('div');
    body.innerHTML = article.html;
    // Fixtures record URLs, not image bytes. Use a local PNG at each placement.
    for (const img of body.querySelectorAll('img')) img.src = 'images/sample.png';
    articles.push({ slug, title: article.title, url, html: body.innerHTML,
      loadImages: async () => [{ key: 'sample', mime_type: 'image/png', blob: new Blob([png]) }] });
    window.close();
  }
  const { window } = new JSDOM();
  globalThis.DOMParser = window.DOMParser;
  globalThis.XMLSerializer = window.XMLSerializer;
  const { blob } = await buildExport(articles, true);
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const html = new TextDecoder().decode(files['combined.html']);
  const titles = articles.map(a => a.title);
  // jsdom has no image decoder. Simulate the browser's EncodingError for bad bytes.
  globalThis.Image = class {
    async decode() {
      const raw = await (await fetch(this.src)).arrayBuffer();
      if (!Buffer.from(raw).equals(png)) throw new DOMException('Invalid image', 'EncodingError');
    }
  };
  const damaged = await buildAzw3('<nav></nav><section><img src="bad" alt="Chart"><img src="bad"><img src="ok"></section>',
    { bad: png.subarray(0, 8), ok: png }, ['Article'], 'Broken image', png);
  assert.equal(damaged.skipped, 1);
  assert.match(await damaged.blob.text(), /Chart\[Image unavailable\]<img src="kindle:embed:0002"/);
  const { blob: book, skipped } = await buildAzw3(html, files, titles, 'Fixture collection', png);
  assert.equal(skipped, 0);
  function splitRecords(data) {
    const offsets = Array.from({ length: data.readUInt16BE(76) }, (_, i) => data.readUInt32BE(78 + 8 * i));
    return offsets.map((p, i) => data.subarray(p, offsets[i + 1]));
  }
  const coverLines = [];
  globalThis.OffscreenCanvas = class {
    getContext() {
      return {
        fillRect() {},
        fillText: text => coverLines.push(text),
        measureText: text => ({ width: text.length * 24 }),
      };
    }
    async convertToBlob() { return new Blob([png]); }
  };
  const heading = `Why A/B? ${'字'.repeat(70)}`;
  const shortTitle = `Why A/B? ${'字'.repeat(51)}`;
  const fileStem = shortTitle.replace('/', '-').replace('?', '-');
  const current = [{ slug: 'article', title: heading, url: 'https://example.org/',
    html: '<p>Article body</p>', loadImages: async () => [] }];
  const zip = await buildExport(current, true, true);
  assert.equal(zip.filename, `${fileStem}.zip`);
  const bundle = unzipSync(new Uint8Array(await zip.blob.arrayBuffer()));
  assert.equal(new TextDecoder().decode(bundle['article-title.txt']), shortTitle);
  const document = new DOMParser().parseFromString(new TextDecoder().decode(bundle['combined.html']), 'text/html');
  assert.equal(document.title, shortTitle);
  assert.equal(document.querySelector('section > h1').textContent, heading);
  assert.equal((await buildExport(current, true)).filename, 'the-collector-export.zip');
  assert.equal(files['article-title.txt'], undefined);
  const single = await buildExport(current, false, true);
  assert.equal(single.filename, `${fileStem}.azw3`);
  const [singleHeader] = splitRecords(Buffer.from(await single.blob.arrayBuffer()));
  const nameOffset = singleHeader.readUInt32BE(84);
  const nameLength = singleHeader.readUInt32BE(88);
  assert.equal(singleHeader.toString('utf8', nameOffset, nameOffset + nameLength), shortTitle);
  assert.equal(coverLines.slice(1, -1).join(' '), shortTitle);

  const { writeKf8 } = await import(join(dir, 'kf8.mjs'));
  const { prepareChapter } = await import(join(dir, 'kf8-chapter.mjs'));
  const longText = '📚文本é & < >'.repeat(5000);
  const section = window.document.createElement('section');
  section.innerHTML = '<h1>Long</h1><div><pre></pre><p>After</p></div><p>End</p>';
  section.querySelector('pre').textContent = longText;
  const long = prepareChapter(section, 'Long', 1);
  assert.ok(long.fragments.length > 10);
  let rebuilt = Buffer.from(long.skeleton);
  for (const { position, data } of long.fragments) {
    assert.ok(data.length > 0 && data.length <= 8192);
    const part = new TextDecoder('utf-8', { fatal: true }).decode(data);
    assert.doesNotMatch(part, /&[^;<>]*$/);
    rebuilt = Buffer.concat([rebuilt.subarray(0, position), data, rebuilt.subarray(position)]);
  }
  const reconstructed = new JSDOM(rebuilt.toString(), { contentType: 'application/xml' });
  assert.equal(reconstructed.window.document.querySelector('section').textContent, section.textContent);
  // Long titles force the contents page itself to span several fragments.
  // The second article must skip every fragment of both the TOC and article one.
  const label = 'Contents '.repeat(1100);
  const nav = `<nav><a>${label}</a><a>Next</a></nav>`;
  const linked = await buildAzw3(`${nav}${section.outerHTML}<section>Next</section>`,
    {}, ['Long', 'Next'], 'Links', png);
  const hrefs = [...(await linked.blob.text()).matchAll(/kindle:pos:fid:([A-V0-9]+):off:/g)]
    .map(match => parseInt(match[1], 32));
  assert.equal(hrefs.length, 2);
  assert.ok(hrefs[0] > 1);
  assert.equal(hrefs[1] - hrefs[0], long.fragments.length);
  const para = window.document.createElement('p');
  const many = Array.from({ length: 4001 }, (_, i) => {
    para.textContent = String(i);
    return prepareChapter(para, `Chapter ${i} — 中文阅读`, i);
  });
  const large = Buffer.from(await writeKf8('Many chapters', many, 'p{}', [png]).arrayBuffer());
  const blocks = splitRecords(large);
  for (const pointer of [244, 248, 252]) {
    const start = blocks[0].readUInt32BE(pointer);
    const master = blocks[start];
    const count = master.readUInt32BE(24);
    const pools = master.readUInt32BE(52);
    assert.ok(count > 1);
    if (pointer !== 252) assert.ok(pools > 1);
    const dataBlocks = blocks.slice(start + 1, start + count + 1);
    assert.equal(dataBlocks.reduce((n, part) => n + part.readUInt32BE(24), 0), master.readUInt32BE(36));
    for (const block of blocks.slice(start, start + count + pools + 1)) assert.ok(block.length <= 65536);
  }
  const data = Buffer.from(await book.arrayBuffer());
  const records = splitRecords(data);
  const header = records[0];
  assert.equal(header.readUInt32BE(36), 8);
  const images = header.readUInt32BE(108);
  assert.deepEqual(records[images], png);
  assert.deepEqual(records[images + 1], png);
  const text = Buffer.concat(records.slice(1, 1 + header.readUInt16BE(8)).map((r, i) =>
    r.subarray(0, Math.min(4096, header.readUInt32BE(4) - 4096 * i)))).toString();
  // Articles may themselves contain nested sections. Count logical chapters.
  assert.equal(records[header.readUInt32BE(244)].readUInt32BE(36), articles.length);
  assert.equal(text.match(/kindle:pos:fid:/g).length, articles.length);
  const placements = html.match(/<img\b/g).length;
  assert.equal(text.match(/kindle:embed:0002/g).length, placements);
  console.log(`AZW3: ${articles.length} articles, ${placements} image placements`);

  if (process.argv.includes('--compare')) {
    await mkdir(join(dir, 'images'));
    await writeFile(join(dir, 'images/sample.png'), png);
    await writeFile(join(dir, 'combined.html'), html);
    await writeFile(join(dir, 'browser.azw3'), data);
    const convert = (...args) => execFileSync('ebook-convert', args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
    convert('combined.html', 'reference.azw3', '--level1-toc', '//h:section/h:h1', '--level2-toc', '/',
      '--level3-toc', '/', '--chapter', '/', '--max-toc-links', '0', '--cover', 'images/sample.png');
    async function readBook(name) {
      convert(`${name}.azw3`, `${name}.epub`, '--chapter', '/');
      const epub = unzipSync(await readFile(join(dir, `${name}.epub`)));
      const parse = path => new JSDOM(new TextDecoder().decode(epub[path]), { contentType: 'application/xml' }).window.document;
      const toc = parse('toc.ncx');
      const chapters = [...toc.querySelectorAll('navPoint')];
      const normalize = s => s.normalize('NFC').replace(/\s+/g, '');
      assert.deepEqual(chapters.map(c => normalize(c.querySelector('text').textContent)), titles.map(normalize));
      const pages = chapters.map(c => parse(c.querySelector('content').getAttribute('src').split('#')[0]));
      return pages.map(page => ({ text: normalize(page.querySelector('body').textContent),
        images: page.querySelectorAll('img').length,
        layout: ['ul', 'ol', 'li', 'pre', 'table', 'blockquote'].map(tag => page.querySelectorAll(tag).length),
        links: [...page.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => /^https?:/.test(h)),
        headings: [...page.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h => normalize(h.textContent)),
      }));
    }
    const actual = await readBook('browser');
    const expected = await readBook('reference');
    for (const [i, chapter] of actual.entries()) {
      for (const key of Object.keys(chapter)) assert.deepEqual(chapter[key], expected[i][key], `${articles[i].slug}: ${key}`);
    }
    console.log('Calibre comparison passed: chapter order, titles, text, headings, links, layout elements and image counts');
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
