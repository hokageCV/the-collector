import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { beforeEach, test } from 'node:test';
import { build } from 'esbuild';

const origin = 'https://simple-rss.chaitanyavaru.com';
const sender = { origin, url: `${origin}/feeds`, frameId: 0 };
const articleUrl = 'https://example.com/article';
const tabs = new Map();
const articles = new Map();
const opened = [];
const removed = [];
const scripts = [];
const writes = [];
let plans = [];
let failWrite = false;
let screenshotCount = 0;

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => {
      for (const listener of listeners) listener(...args);
    },
  };
}

globalThis.chrome = {
  runtime: {
    onMessage: event(),
    onMessageExternal: event(),
    onInstalled: event(),
    sendMessage: async () => {},
  },
  commands: { onCommand: event() },
  tabs: {
    onUpdated: event(),
    onRemoved: event(),
    async create(options) {
      opened.push(options);
      const id = opened.length;
      const { destination = options.url, status = 'complete', ...plan } = plans.shift() ?? {};
      const tab = { id, windowId: 1, url: destination, status, ...plan };
      tabs.set(id, tab);
      return tab;
    },
    async get(id) {
      if (!tabs.has(id)) throw new Error('browser details');
      return tabs.get(id);
    },
    async remove(id) {
      removed.push(id);
      if (!tabs.delete(id)) throw new Error('already closed');
    },
    async captureVisibleTab() {
      screenshotCount++;
      throw new Error('screenshot not available in Node');
    },
  },
  scripting: {
    async executeScript({ target, files, func, args }) {
      const tab = tabs.get(target.tabId);
      assert.ok(tab, 'script target exists');
      const source = func?.toString();
      scripts.push({ target, files, source });
      if (files) return [];
      if (source.includes('location.href')) {
        return [{ documentId: `document-${tab.id}`, result: tab.documentUrl ?? tab.url }];
      }
      if (source.includes('__theCollectorDetect')) {
        if (tab.failCapture) throw new Error('secret browser error');
        const widgets = tab.widgets ?? [{ id: 'widget', in_viewport: true }];
        return [{ result: { widgets, dpr: 1, scroll: {} } }];
      }
      if (source.includes('__theCollectorExtract')) {
        assert.deepEqual(args, [{}]);
        return [{
          result: {
            ok: true,
            title: 'Article',
            html: tab.html ?? '<p>Body</p>',
            url: tab.url,
            images: tab.images,
          },
        }];
      }
      assert.match(source, /window.scrollTo/);
      return [];
    },
  },
};

globalThis.collectorTestDb = {
  getArticleByUrl: async (url) => articles.get(url),
  listArticles: async () => [...articles.values()],
  clearArticles: async () => articles.clear(),
  async saveArticle(article, images) {
    if (failWrite) throw new Error('secret database error');
    const existing = articles.get(article.url);
    assert.ok(!existing || existing.id === article.id, 'URL index is unique');
    writes.push({ ...article, images });
    articles.set(article.url, article);
  },
};

// Exercise the real registered listeners and capture flow with Chrome and
// IndexedDB replaced at their boundaries.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/background.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'esm',
  loader: { '.css': 'text' },
  plugins: [{
    name: 'test-db',
    setup(plugin) {
      plugin.onResolve({ filter: /^\.\/db\/db$/ }, () => ({ path: 'db', namespace: 'test' }));
      plugin.onLoad({ filter: /^db$/, namespace: 'test' }, () => ({
        contents: 'export const { getArticleByUrl, listArticles, saveArticle, clearArticles } = globalThis.collectorTestDb;',
      }));
    },
  }],
});
await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

function message(channel, payload, source = sender) {
  const [listener] = chrome.runtime[channel].listeners;
  return new Promise((resolve, reject) => {
    let responded = false;
    const asynchronous = listener(payload, source, (response) => {
      responded = true;
      resolve(response);
    });
    if (!asynchronous && !responded) reject(new Error('Listener did not respond'));
  });
}

function save(url = articleUrl) {
  return message('onMessageExternal', { type: 'save-url', url });
}

beforeEach(() => {
  assert.equal(chrome.tabs.onUpdated.listeners.size, 0);
  assert.equal(chrome.tabs.onRemoved.listeners.size, 0);
  tabs.clear();
  articles.clear();
  for (const calls of [opened, removed, scripts, writes]) calls.length = 0;
  plans = [];
  failWrite = false;
  screenshotCount = 0;
});

test('manifest and listener admit only the exact HTTPS top-level origin', async () => {
  const manifest = JSON.parse(await readFile(new URL('../dist/manifest.json', import.meta.url)));
  assert.deepEqual(manifest.externally_connectable, { matches: [`${origin}/*`] });
  const ping = (source) => message('onMessageExternal', { type: 'ping' }, source);
  assert.deepEqual(await ping(sender), { ok: true });
  for (const source of [
    { ...sender, frameId: 1 },
    { ...sender, frameId: undefined },
    { ...sender, origin: 'null' },
    { ...sender, url: `${origin}.example/` },
    { ...sender, url: `${origin}:8443/` },
    { ...sender, origin: origin.replace('https:', 'http:'), url: sender.url.replace('https:', 'http:') },
    {},
  ]) {
    assert.deepEqual(await ping(source), { ok: false, reason: 'Unauthorized sender' });
  }
  assert.deepEqual(await message('onMessageExternal', { type: 'save' }), {
    ok: false, reason: 'Unsupported message',
  });
  assert.deepEqual(opened, []);
});

test('invalid, credentialed and private/local URL literals never open tabs', async () => {
  for (const url of [
    null, '/relative', 'file:///etc/hosts', 'https://', 'https://user:pass@example.com',
    'http://localhost.', 'http://printer.local', 'http://router', 'http://home.arpa',
    'http://0x7f000001', 'http://127.1', 'http://192.168.0.1', 'http://172.31.1.2',
    'http://10.0.0.1', 'http://169.254.169.254', 'http://100.64.0.1',
    'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://[fe80::1]', 'http://[fd00::1]',
  ]) {
    assert.deepEqual(await save(url), { ok: false, reason: 'Invalid article URL' }, String(url));
  }
  assert.deepEqual(opened, []);
});

test('external save uses an inactive tab and pinned document without screenshots', async () => {
  assert.deepEqual(await save(), { ok: true, status: 'saved' });
  assert.deepEqual(await save('https://EXAMPLE.COM:443/article'), { ok: true, status: 'duplicate' });
  assert.deepEqual(opened, [{ url: articleUrl, active: false }]);
  assert.deepEqual(removed, [1]);
  assert.equal(tabs.size, 0);
  assert.equal(writes.length, 1);
  assert.equal(screenshotCount, 0);
  assert.ok(scripts.slice(1).every(({ target }) => target.documentIds?.[0] === 'document-1'));
});

test('concurrent requests deduplicate matching inputs and matching redirect destinations', async () => {
  plans = [{ destination: articleUrl }, { destination: articleUrl }];
  const alias = 'https://example.org/alias';
  const results = await Promise.all([save(alias), save(alias), save('https://example.org/other')]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['duplicate', 'duplicate', 'saved']);
  assert.ok(results.every(({ ok }) => ok));
  assert.equal(opened.length, 2);
  assert.deepEqual(removed.sort(), [1, 2]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, articleUrl);
});

test('private redirect destinations are rejected before injecting the capture script', async () => {
  plans = [
    { destination: 'http://127.0.0.1/secret' },
    { documentUrl: 'http://[::1]/secret' },
  ];
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await save(), { ok: false, reason: 'Invalid destination URL' });
  }
  assert.equal(scripts.length, 1);
  assert.match(scripts[0].source, /location.href/);
  assert.deepEqual(removed, [1, 2]);
  assert.deepEqual(writes, []);
});

test('external image localization skips private literals and disables fetch redirects', async (t) => {
  const imageUrl = 'https://images.example.com/image.png';
  plans = [{ images: ['http://127.0.0.1/image.png', imageUrl] }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('image'));
  assert.deepEqual(await save(), { ok: true, status: 'saved' });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, { credentials, redirect, signal }] = fetch.mock.calls[0].arguments;
  assert.equal(url, imageUrl);
  assert.equal(credentials, 'omit');
  assert.equal(redirect, 'error');
  assert.ok(signal instanceof AbortSignal);
  assert.equal(writes[0].images[0].original_src, imageUrl);
});

test('external image deadline preserves completed images and skips the rest without placeholders', async (t) => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const images = ['first', 'slow', 'last'].map((name) => `https://example.com/${name}.png`);
  plans = [{ images, html: images.map((url) => `<img src="${url}">`).join('') }];
  const fetch = t.mock.method(globalThis, 'fetch', (url) =>
    url === images[0] ? Promise.resolve(new Response('first image')) : new Promise(() => {}),
  );
  let placeholders = 0;
  const originalCanvas = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class {
    constructor() { placeholders++; }
  };
  t.after(() => {
    if (originalCanvas === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = originalCanvas;
  });

  const pending = save();
  await setImmediate();
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[20_000]]);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), images.slice(0, 2));
  assert.ok(fetch.mock.calls.every(({ arguments: [, options] }) => options.signal === controller.signal));

  controller.abort();
  assert.deepEqual(await pending, { ok: true, status: 'saved' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(placeholders, 0);
  assert.deepEqual(writes[0].images.map(({ original_src }) => original_src), [images[0]]);
  assert.ok(!writes[0].html.includes(images[0]));
  assert.ok(writes[0].html.includes(images[1]));
  assert.ok(writes[0].html.includes(images[2]));
});

test('a slow image download leaves the write queue free and rechecks duplicates before saving', async (t) => {
  const imageUrl = 'https://example.com/slow.png';
  const alias = 'https://example.org/alias';
  plans = [{ destination: articleUrl, images: [imageUrl] }, { widgets: [] }];
  let finishDownload;
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => {
    finishDownload = resolve;
  }));

  const slowSave = save(alias);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(writes.length, 0);

  const tab = await chrome.tabs.create({ url: articleUrl, active: true });
  const manual = await message('onMessage', { type: 'save', tabId: tab.id });
  assert.equal(manual.ok, true);
  finishDownload(new Response('slow image'));
  assert.deepEqual(await slowSave, { ok: true, status: 'duplicate' });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].images, []);
});

test('manual image localization uses the regular fetch without an external deadline', async (t) => {
  const imageUrl = 'https://example.com/image.png';
  plans = [{ images: [imageUrl], widgets: [] }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('image'));
  const tab = await chrome.tabs.create({ url: articleUrl, active: true });

  const response = await message('onMessage', { type: 'save', tabId: tab.id });
  assert.equal(response.ok, true);
  assert.deepEqual(fetch.mock.calls[0].arguments, [imageUrl, { credentials: 'omit' }]);
  assert.equal(writes[0].images[0].original_src, imageUrl);
});

test('loading completes on a matching tab update', async () => {
  plans = [{ status: 'loading' }];
  const pending = save();
  await setImmediate();
  chrome.tabs.onUpdated.emit(99, { status: 'complete' });
  assert.deepEqual(scripts, []);
  chrome.tabs.onUpdated.emit(1, { status: 'complete' });
  assert.deepEqual(await pending, { ok: true, status: 'saved' });
  assert.deepEqual(removed, [1]);
});

test('timeout and early tab closure clean up and allow retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  plans = [{ status: 'loading' }, { status: 'loading' }];
  const timeout = save();
  await setImmediate();
  t.mock.timers.tick(20_000);
  assert.deepEqual(await timeout, { ok: false, reason: 'Page load timed out' });
  const closed = save();
  await setImmediate();
  tabs.delete(2);
  chrome.tabs.onRemoved.emit(2);
  assert.deepEqual(await closed, { ok: false, reason: 'Page was closed' });
  assert.deepEqual(await save(), { ok: true, status: 'saved' });
  assert.deepEqual(removed, [1, 2, 3]);
});

test('capture and database failures return generic reasons, close tabs and allow retry', async () => {
  plans = [{ failCapture: true }];
  assert.deepEqual(await save(), { ok: false, reason: 'Could not capture article' });
  failWrite = true;
  assert.deepEqual(await save(), { ok: false, reason: 'Could not save article' });
  failWrite = false;
  assert.deepEqual(await save(), { ok: true, status: 'saved' });
  assert.deepEqual(removed, [1, 2, 3]);
});

test('manual capture still attempts widget screenshots', async () => {
  const tab = await chrome.tabs.create({ url: articleUrl, active: true });
  const response = await message('onMessage', { type: 'capture-article', tabId: tab.id });
  assert.equal(response.ok, true);
  assert.equal(screenshotCount, 1);
  assert.deepEqual(removed, []);
  assert.ok(scripts.every(({ target }) => !target.documentIds));
});
