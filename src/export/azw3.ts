import { writeKf8 } from './kf8';
import { kindleId, prepareChapter } from './kf8-chapter';

// Reflowable Kindle styles: leave body size, colors and font to the reader.
const styles = `
h1 { font-size: 1.7em; font-style: italic; margin: 0 0 .6em; }
h2 { font-size: 1.35em; }
h3 { font-size: 1.15em; }
p, li { text-indent: 0; margin: .5em 0; }
.meta, figcaption { font-size: .82em; }
.article-end { text-align: center; margin-top: 3em; font-size: .75em; }
img { max-width: 100%; height: auto; }
img.emoji { height: 1em; vertical-align: -.15em; }
figure { margin: 1em 0; text-align: center; }
blockquote { margin: 1em; padding-left: .8em; border-left: 2px solid; font-style: italic; }
pre, code { font-family: monospace; font-size: .9em; white-space: pre-wrap; word-wrap: break-word; }
table { border-collapse: collapse; font-size: .9em; }
th, td { border: 1px solid; padding: .25em; }`;

export async function readingListCover(date: string, articleTitle?: string): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = new OffscreenCanvas(600, 800);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Cover rendering unavailable');
  ctx.fillStyle = '#faf7ef';
  ctx.fillRect(0, 0, 600, 800);
  ctx.fillStyle = '#171717';
  ctx.fillRect(54, 60, 492, 6);
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText('THE COLLECTOR', 54, 110);
  if (articleTitle) {
    ctx.font = 'italic 48px serif';
    const lines: string[] = [];
    for (const word of articleTitle.split(' ')) {
      const last = lines.length - 1;
      const next = last < 0 ? word : `${lines[last]} ${word}`;
      if (last >= 0 && ctx.measureText(next).width <= 492) lines[last] = next;
      else lines.push(word);
    }
    lines.forEach((line, i) => ctx.fillText(line, 54, 420 + (i - (lines.length - 1) / 2) * 60, 492));
  } else {
    ctx.font = 'italic 90px serif';
    ctx.fillText('My Reading', 54, 375, 492);
    ctx.fillText('List', 54, 470);
  }
  ctx.font = '32px sans-serif';
  ctx.fillText(date, 54, 710);
  ctx.fillRect(54, 738, 492, 2);
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg' })).arrayBuffer());
}

async function kindleImage(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const image = new Image();
  const type = /<svg[\s>]/i.test(new TextDecoder().decode(data.subarray(0, 1024))) ? 'image/svg+xml' : '';
  image.src = URL.createObjectURL(new Blob([data.slice()], { type }));
  try {
    // Servers sometimes return an HTML error page with a successful HTTP status.
    // Validate even formats that can be embedded without transcoding.
    await image.decode();
    if ((data[0] === 0xff && data[1] === 0xd8) || (data[0] === 0x89 && data[1] === 0x50) ||
        (data[0] === 0x47 && data[1] === 0x49)) return data.slice(); // JPEG, PNG, GIF
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const canvas = new OffscreenCanvas(Math.max(1, image.width * scale), Math.max(1, image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image rendering unavailable');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

export async function buildAzw3(html: string, files: Record<string, Uint8Array>, titles: string[],
  title: string, cover: Uint8Array<ArrayBuffer>) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const sections = [...doc.body.querySelectorAll(':scope > nav, :scope > section')];
  if (!titles.length || sections.length !== titles.length + 1) throw new Error('Invalid article layout');
  const resources = [cover];
  const images = new Map<string, string>();
  const failed = new Set<string>();
  for (const img of doc.querySelectorAll('img')) {
    const path = img.getAttribute('src') ?? '';
    img.removeAttribute('srcset');
    if (!Object.hasOwn(files, path)) {
      img.replaceWith(img.alt);
      continue;
    }
    if (!images.has(path) && !failed.has(path)) {
      try {
        const id = resources.push(await kindleImage(files[path]));
        images.set(path, `kindle:embed:${kindleId(id)}`);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'EncodingError')) throw error;
        failed.add(path);
      }
    }
    const src = images.get(path);
    if (src) img.setAttribute('src', src);
    else img.replaceWith(img.alt || '[Image unavailable]');
  }
  const [nav, ...articles] = sections;
  const chapters = articles.map((article, i) => prepareChapter(article, titles[i], i + 1));
  const links = nav.querySelectorAll('a');
  // Fixed-width links let us measure the contents page before we know how
  // many fragments precede the first article, even for a multi-page TOC.
  const target = (id: number) => `kindle:pos:fid:${kindleId(id)}:off:0000000000`;
  links.forEach(link => link.setAttribute('href', target(0)));
  let fid = prepareChapter(nav, 'Contents', 0).fragments.length;
  links.forEach((link, i) => {
    link.setAttribute('href', target(fid));
    fid += chapters[i].fragments.length;
  });
  chapters.unshift(prepareChapter(nav, 'Contents', 0));
  return { blob: writeKf8(title, chapters, styles, resources), skipped: failed.size };
}
