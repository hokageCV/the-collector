import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/db/db.ts'], format: 'esm', write: false });
const db = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

test('export cleanup preserves concurrent saves, overwrites and their images', async () => {
  const save = id => db.saveArticle({ id, url: `https://example.org/${id}`, saved_at: 100 },
    [{ key: `img-${id}`, article_id: id }]);
  await save('original');
  await save('edited');
  // Older records have no revision. A fresh save always gets one.
  const conn = await db.openDB();
  conn.transaction('articles', 'readwrite').objectStore('articles').put({ id: 'legacy' });
  const snapshot = (await db.listArticles()).map(({ id, revision }) => ({ id, revision }));
  await save('new');
  await save('edited');
  await db.clearExportedArticles(snapshot);
  assert.deepEqual((await db.listArticles()).map(a => a.id).sort(), ['edited', 'new']);
  assert.deepEqual(await db.getImagesForArticle('original'), []);
  for (const id of ['edited', 'new']) assert.equal((await db.getImagesForArticle(id)).length, 1);
});
