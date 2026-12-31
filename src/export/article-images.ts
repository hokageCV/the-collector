const MAX_IMAGE_WIDTH = 1600;

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
};

export function imagePath(key: string, mime: string): string {
  return `images/${key}.${MIME_EXT[mime] ?? 'img'}`;
}

export interface ArticleImage {
  key: string;
  original_src: string;
  blob: Blob;
  mime_type: string;
}

async function fetchImage(
  url: string,
  options: Pick<RequestInit, 'redirect' | 'signal'>,
): Promise<{ blob: Blob; mime: string }> {
  const resp = await fetch(url, { credentials: 'omit', ...options });
  if (!resp.ok) throw new Error(`fetch failed: ${resp.status}`);
  const blob = await resp.blob();
  options.signal?.throwIfAborted();
  const mime = blob.type || 'image/jpeg';

  try {
    const bitmap = await createImageBitmap(blob);
    try {
      options.signal?.throwIfAborted();
      if (bitmap.width > MAX_IMAGE_WIDTH) {
        const scale = MAX_IMAGE_WIDTH / bitmap.width;
        const canvas = new OffscreenCanvas(MAX_IMAGE_WIDTH, Math.round(bitmap.height * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
          return { blob: out, mime: 'image/jpeg' };
        }
      }
    } finally {
      bitmap.close();
    }
  } catch {
    // Keep the original when it cannot be resized.
  }
  return { blob, mime };
}

async function makePlaceholderImage(): Promise<{ blob: Blob; mime: string }> {
  const canvas = new OffscreenCanvas(800, 450);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.fillStyle = '#e8eaed';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#bdc1c6';
  ctx.lineWidth = 4;
  ctx.strokeRect(12, 12, canvas.width - 24, canvas.height - 24);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { blob, mime: 'image/png' };
}

export async function localizeImages(
  html: string,
  urls: string[],
  keepImage: (image: ArticleImage) => void | Promise<unknown>,
  options: { redirect?: RequestRedirect; signal?: AbortSignal } = {},
): Promise<string> {
  const replacements = new Map<string, string>();
  const { signal } = options;

  async function localize() {
    for (const url of urls) {
      if (signal?.aborted) break;
      const keep = async ({ blob, mime }: { blob: Blob; mime: string }) => {
        if (signal?.aborted) return;
        const key = crypto.randomUUID();
        await keepImage({ key, original_src: url, blob, mime_type: mime });
        replacements.set(url, imagePath(key, mime));
      };
      try {
        await keep(await fetchImage(url, options));
      } catch {
        if (signal?.aborted) break;
        try {
          await keep(await makePlaceholderImage());
        } catch {
          // Leave the original URL if even the placeholder cannot be kept.
        }
      }
    }
  }

  if (!signal) {
    await localize();
  } else if (!signal.aborted) {
    // Fetch observes the signal, but image decoding and resizing cannot be
    // canceled. Return the completed replacements even if either is pending.
    let onAbort!: () => void;
    const deadline = new Promise<void>((resolve) => { onAbort = resolve; });
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([localize(), deadline]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  for (const [url, local] of replacements) {
    // Serialized attributes may escape ampersands.
    html = html.split(url.replace(/&/g, '&amp;')).join(local);
    html = html.split(url).join(local);
  }
  return html;
}
