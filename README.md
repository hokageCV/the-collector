# The Collector

A Manifest V3 browser extension that extracts a blog article from the current
tab, sanitizes it (Readability + DOMPurify), stores it locally in IndexedDB,
and writes Kindle books (`.azw3`) directly in the browser. Exporting saved
articles works offline. Each browser profile has its own collection.

## Install (unpacked)

1. `npm install`
2. `npm run build` (outputs to `dist/`)
3. Open `chrome://extensions` (or `brave://extensions`), enable **Developer
   mode**, **Load unpacked**, and select the `dist/` folder.

### Optional: use installed Calibre (Linux)

For the previous conversion pipeline, enable **Use installed Calibre** on
the Saved Articles page and install the native host:

```bash
./native-host/install.sh --extension-id <PASTE_ID_HERE>
```

Find the ID on the extensions page (Developer mode) under The Collector.
Details, Brave/Chromium paths, and uninstall: `native-host/README.md`.

Notes:

- The ID is derived from the repo's absolute path: **reloading is safe**,
  and reinstalling at the same path keeps the same ID (no need to re-run
  `install.sh`). Moving the repo directory changes the ID — re-run
  `install.sh` with the new one.
- The host registration lives outside the extension on purpose: Chrome only
  talks to hosts installed at OS level that whitelist your extension ID.
  No restart of the browser is needed after registering.
- Prerequisites: `python3` and [Calibre](https://calibre-ebook.com/)
  (`ebook-convert` on PATH).

## Usage

- Click the toolbar icon and press **Save** to clip the current article.
- In the popup header, choose **Export current article** to export the active tab without saving it or changing your collection.
- Or press **Ctrl+Shift+E** from any tab — same save flow, no popup needed. 
  - Remappable at `chrome://extensions/shortcuts`.

## Save from Simple RSS

1. Build the extension and reload the existing unpacked installation. Copy
   The Collector's ID from `chrome://extensions` or `brave://extensions`.
2. In the same browser profile, open [Simple RSS](https://simple-rss.chaitanyavaru.com/)
   and connect The Collector under **Profile → Integrations** using that ID.
3. Choose **Save to Collector** on an article. The extension opens the publisher
   URL in a background tab, extracts the page, and closes the tab. Export to
   Kindle as usual. Saving does not change the article's read status.

The connection is local to that browser and Simple RSS account. Reconnect if
you clear site data or the extension ID changes. Keep the unpacked extension at
the same path to retain its ID, local collection, and native host registration.

Only the deployed Simple RSS origin can request saves. Disconnecting in
Simple RSS removes its saved ID and hides the buttons; the extension still
trusts that origin. Page loading and image downloads each have a 20-second
budget. Images still pending at the deadline may be unavailable offline.
Background saves skip
interactive widget screenshots because Chrome can only capture the visible
tab. For pages that require interaction or sign-in, open the publisher's page
and use the toolbar instead.

## Convert to Kindle (.azw3)

Export from the popup or Options page. The default TypeScript writer creates
a standalone KF8 book with a dated cover, a linked contents page and one
chapter per article. It uses reflowable styles and uncompressed text. Files
can be larger than Calibre's and page layout can differ. Keep the popup open
until the download starts. For long exports, use the Options page.

**Export** keeps the collection. **Export & clear** removes only unchanged exported articles after the
download succeeds (and after conversion in Calibre mode). The extension
remembers your choice. If the browser cannot decode an image, it substitutes alt
text, reports the skipped image count and keeps the collection. Use **Export** to check a book on your Kindle first.

In Calibre mode the extension downloads a ZIP and the native host converts it
to `reading_list_<date>.azw3`, then deletes the ZIP. On failure the ZIP stays
in Downloads. This mode retains the local wallpaper cover feature.

`npm test` exercises the writer without Calibre. `npm run test:calibre`
also round-trips both exporters through Calibre's EPUB output and compares
chapter order, text, headings, links, selected layout elements and image
counts. Fixture images use a local PNG because the corpus stores URLs.

Each article is its own Kindle chapter. The section is a page break and the
`<h1>` is the first node on that page, with nothing above it — Kindle assigns a
page to the previous chapter when text precedes the new chapter's heading, and
reports that page as "Chapter complete". Keeping the heading first is what makes
chapter progress advance into the next article. Subheadings stay in the article
text but are not separate Kindle navigation entries, so time left in chapter
tracks the entire article.

Manual fallback (no native host):

```bash
unzip the-collector-export.zip -d export/ && cd export/ \
  && DT=$(date '+%Y-%m-%d_%H-%M') \
  && ebook-convert combined.html "../reading_list_${DT}.azw3" \
    --title "My Reading List $(date '+%Y-%m-%d %H:%M')" \
    --authors "Various" \
    --level1-toc '//h:section/h:h1' \
    --level2-toc / --level3-toc / \
    --chapter / --max-toc-links 0 \
  && cd .. && rm -rf export/ the-collector-export.zip
```


## Emoji

Kindle firmware fonts (Bookerly, Amazon Ember) have no emoji glyphs, so emoji
straight from the page render as empty boxes on the device. During export each
emoji is rasterized to a monochrome PNG with a bundled Noto Emoji font and
inserted as an inline `<img>` (`height: 1em`), so it flows with the sentence
instead of breaking the line. Images are deduplicated per distinct emoji and
live in `emoji/` inside the ZIP.

The pass runs at export time, not at save time: stored HTML stays untouched for
the in-extension reader, and already-saved articles are fixed on the next
export. Emoji inside `pre`/`code` are left alone, and any emoji the renderer
cannot draw stays as text rather than becoming a blank image.

## Troubleshooting optional Calibre conversion

| Symptom | Likely cause | Fix |
|---|---|---|
| Only the ZIP appears, no `.azw3` | Native host not registered | Run `./native-host/install.sh --extension-id <ID>` |
| `Native host not installed` in status | `allowed_origins` ID mismatch (repo moved?) | Re-run `install.sh` with the current ID |
| `Calibre is required…` | `ebook-convert` not on PATH | Install Calibre |
| ZIP kept + conversion error | Conversion itself failed | Read the status message; the ZIP is preserved deliberately |
| Articles never clear | Clear happens only after verified success | Fix the conversion error above first |

To check the host by hand (no browser):

```bash
./native-host/test-roundtrip.sh
```


## Interactive widgets

Many posts embed diagrams built from live DOM (`<svg>`, `<canvas>`, buttons,
sliders) rather than static `<img>` tags. The default sanitizer would discard
those. The extension detects likely interactive containers, screenshots each one
(cropped to its bounding box), and splices the screenshot in as a normal
`<img>` before extraction — so it flows through the usual image pipeline and
survives the Calibre export.

Detection is heuristic and conservative (it favors false negatives — an
untagged widget just degrades to today's text-soup behavior, never a crash). If
the heuristic misses a widget, or captures something it shouldn't, tag it
manually from the devtools console before saving:

- `data-collector-capture` — force a container to be captured, whatever the score.
- `data-collector-skip` — force a container to be ignored.

Example:

```js
document.querySelector('#my-diagram').setAttribute('data-collector-capture', '');
```

## Known limitations

- **Viewport height**: a screenshot only covers what is on screen at capture
  time. A widget taller than the viewport is cropped to the visible portion
  (no multi-shot stitching yet). Scroll it into view manually if a specific
  region matters.
- **Single state**: only the widget's current/initial render is captured, not
  hover or other interactive states.
- Save time scales with widget count (captures run serially, ~0.5s each).
