import type { ExportConvertRequest, ExportConvertResponse, ExportMode } from '../messages';
import { buildAzw3, readingListCover } from './azw3';
import { zipSync } from 'fflate';
import { listArticles, getImagesForArticle } from '../db/db';
import themeCss from '../styles/theme.css';
import { imagePath, type ArticleImage } from './article-images';
import { replaceEmojiWithImages, containsEmoji } from './emoji';
import { createEmojiRenderer } from './emoji-render';
import { articleSectionHtml, escapeHtml, type ArticleSection } from './article-section';

interface BundleArticle extends ArticleSection {
  loadImages: () => Promise<ArticleImage[]>;
}

interface CurrentArticleBundle {
  title: string;
  url: string;
  html: string;
  images: ArticleImage[];
}

function currentArticleName(heading: string) {
  const normalized = heading.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  // 60 code points also fit in a 255-byte filename with room for the extension and collision suffix.
  const limit = 60;
  const title = Array.from(normalized).slice(0, limit).join('').trimEnd() || 'Untitled article';
  const stem = title.replace(/[<>:"/\\|?*]/g, '-').replace(/^[. ]+|[. ]+$/g, '') || 'Untitled article';
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i;
  return { title, stem: reserved.test(stem) ? `_${Array.from(stem).slice(0, limit - 1).join('')}` : stem };
}

export async function waitForDownloadCompletion(id: number): Promise<void> {
  const item = (await chrome.downloads.search({ id }))[0];
  if (!item) throw new Error('Export download was removed');
  if (item.state === 'complete') return;
  if (item.state === 'interrupted') throw new Error('Export download was cancelled or interrupted');
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      chrome.downloads.onChanged.removeListener(onChanged);
      reject(new Error('Export download timed out'));
    }, 60_000);

    function onChanged(delta: chrome.downloads.DownloadDelta): void {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'complete') {
        clearTimeout(timeoutId);
        chrome.downloads.onChanged.removeListener(onChanged);
        resolve();
      } else if (delta.state.current === 'interrupted') {
        clearTimeout(timeoutId);
        chrome.downloads.onChanged.removeListener(onChanged);
        reject(new Error('Export download was cancelled or interrupted'));
      }
    }

    chrome.downloads.onChanged.addListener(onChanged);
  });
}

export async function getDownloadPath(id: number): Promise<string> {
  const [item] = await chrome.downloads.search({ id });
  if (!item?.filename) throw new Error('Could not locate the download on disk');
  return item.filename;
}

/**
 * Builds the export in memory. Runs in an extension page (popup/options):
 * emoji rasterization needs DOMParser and canvas, which a service worker has
 * no access to.
 */
export async function buildExport(articles: BundleArticle[], native: boolean, currentArticle = false) {
  if (articles.length === 0) throw new Error('No articles to export');

  const name = currentArticle ? currentArticleName(articles[0].title) : undefined;
  const toc = articles
    .map((a) => `<li><a href="#${a.slug}">${escapeHtml(a.title)}</a></li>`)
    .join('\n');

  const sections = articles.map(articleSectionHtml).join('\n');

  let doc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(name?.title ?? 'The Collector — Reading List')}</title>
<style>
${themeCss}
  * { box-sizing: border-box; }
  body {
    font-family: Georgia, 'Iowan Old Style', 'Times New Roman', serif;
    max-width: 44em;
    margin: 0 auto;
    padding: 3em 1.5em 5em;
    line-height: 1.65;
    background:
      radial-gradient(90% 40% at 50% -10%, rgba(255, 152, 0, 0.05), transparent 60%),
      var(--color-c-background);
    color: var(--color-c-text);
  }
  nav {
    margin: 0 0 3.5em;
    padding: 1.6em 1.8em;
    background: var(--color-c-surface);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-card);
  }
  nav h1 {
    margin: 0 0 0.7em;
    font-style: italic;
    font-weight: 500;
    font-size: 1.15em;
    color: var(--color-c-accent-subtle);
  }
  nav ol { margin: 0; padding-left: 1.4em; }
  nav li { margin: 0.35em 0; }
  nav a { color: var(--color-c-text); text-decoration: none; }
  nav a:hover { color: var(--color-c-accent-subtle); }
  section {
    margin-bottom: 4.5em;
    break-before: page;
    page-break-before: always;
  }
  section:first-of-type {
    break-before: auto;
    page-break-before: auto;
  }
  .article-boundary {
    margin: 0 0 2.5em;
    text-align: center;
    font-size: 0.75em;
    letter-spacing: 0.08em;
    color: var(--color-c-accent);
  }
  .article-end {
    margin: 3.5em 0 0;
  }
  section > h1 {
    margin: 0 0 0.6em;
    font-style: italic;
    font-weight: 400;
    font-size: 1.9em;
    line-height: 1.25;
  }
  .meta {
    margin: 0 0 1.6em;
    color: var(--color-c-text-muted);
    font-size: 0.82em;
  }
  a { color: var(--color-c-accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  img { max-width: 100%; height: auto; border-radius: 10px; }
  /* Emoji are inlined as PNGs (see src/export/emoji.ts) because Kindle fonts
     have no emoji glyphs. 1em keeps the image inside the line box, so lines
     that contain emoji do not gain extra leading. */
  img.emoji {
    height: 1em;
    width: auto;
    vertical-align: -0.15em;
    border-radius: 0;
  }
  blockquote {
    margin: 1.4em 0;
    padding: 0.2em 0 0.2em 1.2em;
    border-left: 3px solid var(--color-c-accent);
    color: var(--color-c-text-muted);
    font-style: italic;
  }
  pre {
    background: var(--color-c-surface-muted);
    padding: 1em 1.2em;
    overflow-x: auto;
    border-radius: var(--radius-md);
    line-height: 1.5;
    font-size: 0.88em;
  }
  code {
    background: var(--color-c-surface-muted);
    padding: 0.12em 0.38em;
    border-radius: 6px;
    font-size: 0.9em;
  }
  pre code { background: transparent; padding: 0; }
  hr {
    border: none;
    height: 3px;
    width: 110px;
    margin: 2.5em auto;
    border-radius: 99px;
    background: var(--color-c-border);
  }
</style>
</head>
<body>
<nav>
<h1>Contents</h1>
<ol>
${toc}
</ol>
</nav>
${sections}
</body>
</html>`;

  const files: Record<string, Uint8Array> = {};

  for (const a of articles) {
    const imgs = await a.loadImages();
    for (const img of imgs) {
      const path = imagePath(img.key, img.mime_type);
      files[path] = new Uint8Array(await img.blob.arrayBuffer());
    }
  }

  // Emoji are rasterized here rather than at save time so the stored article
  // stays untouched (the in-extension reader renders emoji natively), and so
  // one pass also covers titles and any article saved before this existed.
  // The pre-check keeps emoji-free exports byte-identical and skips the font.
  if (containsEmoji(doc)) {
    const renderEmoji = await createEmojiRenderer();
    if (renderEmoji) {
      const parsed = new DOMParser().parseFromString(doc, 'text/html');
      const { assets, replaced } = await replaceEmojiWithImages(parsed.body, renderEmoji);
      if (replaced > 0) {
        doc = `<!doctype html>\n${parsed.documentElement.outerHTML}`;
        for (const [name, bytes] of assets) files[`emoji/${name}`] = bytes;
      }
    }
  }

  if (!native) {
    const now = new Date();
    const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ');
    const title = name?.title ?? `My Reading List ${stamp}`;
    const stem = name?.stem ?? `reading_list_${stamp.replace(' ', '_').replace(':', '-')}`;
    const cover = await readingListCover(stamp, name?.title);
    const { blob, skipped } = await buildAzw3(doc, files, articles.map(a => a.title), title, cover);
    return { blob, skipped, filename: `${stem}.azw3` };
  }
  const encoder = new TextEncoder();
  files['combined.html'] = encoder.encode(doc);
  if (name) files['article-title.txt'] = encoder.encode(name.title);

  const zipped = zipSync(files, { level: 6 });
  return { skipped: 0, blob: new Blob([zipped], { type: 'application/zip' }), filename: `${name?.stem ?? 'the-collector-export'}.zip` };
}

/**
 * Page-context entry point (URL.createObjectURL is unavailable in the service
 * worker). Builds the file, starts the browser download, and returns the
 * download id plus a revoker. The caller hands the id to the service worker,
 * which waits for completion, converts, and cleans up — so this page may
 * close (e.g. popup auto-close) right after this resolves.
 */
export async function startBundleDownload(
  current?: CurrentArticleBundle,
) {
  const saved = current ? [] : await listArticles();
  const articles = current
    ? [{ ...current, slug: 'article', loadImages: async () => current.images }]
    : saved.map((article) => ({
        ...article,
        savedLabel: new Date(article.saved_at).toLocaleDateString(),
        loadImages: () => getImagesForArticle(article.id),
      }));
  const native = (await chrome.storage.local.get('useCalibre')).useCalibre === true;
  const { blob, filename, skipped } = await buildExport(articles, native, current !== undefined);
  const url = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
    });
    const snapshot = saved.map(({ id, revision }) => ({ id, revision }));
    return { downloadId, native, snapshot, skipped, revokeUrl: () => URL.revokeObjectURL(url) };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export function exportToBackground(
  { downloadId, native, snapshot, skipped }: Awaited<ReturnType<typeof startBundleDownload>>,
  mode: ExportMode,
): Promise<ExportConvertResponse> {
  // Keep the originals if a damaged image made the book incomplete.
  const request: ExportConvertRequest = { type: 'export-convert', downloadId, native, mode: skipped ? 'export' : mode, snapshot };
  return new Promise(resolve => {
    chrome.runtime.sendMessage(request, (resp: ExportConvertResponse) => {
      if (resp?.ok && skipped) {
        resp.warning = `Skipped unreadable images: ${skipped}.` + (mode === 'clear' ? ' Collection kept.' : '');
      }
      resolve(resp ?? { ok: false, message: chrome.runtime.lastError?.message ?? 'no response' });
    });
  });
}
