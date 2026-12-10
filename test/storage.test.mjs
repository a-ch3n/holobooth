/**
 * server/storage.js: the guests' photos on disk or in Vercel Blob. The Blob
 * side runs against a stand-in with @vercel/blob's put/get/list shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const express = require('express');
const { createStorage, createDiskStorage, createBlobStorage, safeName, isFileName } = require('../server/storage.js');

/** @vercel/blob's put/get/list, in memory. */
function fakeBlob() {
  const store = new Map();
  const calls = [];
  return {
    store, calls,
    async put(pathname, body, opts) {
      calls.push({ op: 'put', pathname, opts });
      if (!opts.allowOverwrite && store.has(pathname)) throw new Error('BlobError: This blob already exists');
      store.set(pathname, { body: Buffer.from(body), contentType: opts.contentType, access: opts.access });
      return { url: `https://store.private.blob.vercel-storage.com/${pathname}`, pathname };
    },
    async get(pathname, { access }) {
      const b = store.get(pathname);
      if (!b) return null;
      if (b.access !== access) throw new Error('BlobAccessError');
      return { statusCode: 200, stream: new Blob([b.body]).stream(), headers: new Headers(), blob: { contentType: b.contentType, size: b.body.length, pathname } };
    },
    async list({ prefix = '', cursor }) {
      const all = [...store.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + 2);
      return { blobs: page.map(pathname => ({ pathname })), hasMore: start + 2 < all.length, cursor: String(start + 2) };
    },
  };
}

/** Serve storage.sendFile on a throwaway port and fetch one file. */
async function fetchVia(storage, id, name) {
  const app = express();
  app.get('/f', (_req, res) => storage.sendFile(res, id, name));
  const srv = app.listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/f`);
    return { status: r.status, type: r.headers.get('content-type'), body: Buffer.from(await r.arrayBuffer()) };
  } finally { srv.close(); }
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ID = '0123456789abcdef0123456789abcdef';

for (const [kind, make] of [
  ['disk', () => createDiskStorage({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'hb-media-')) })],
  ['blob', () => createBlobStorage({ api: fakeBlob() })],
]) {
  test(`${kind}: meta and files round-trip, and missing ones read as absent`, async () => {
    const s = make();
    assert.equal(s.kind, kind);
    assert.equal(await s.getMeta(ID), null);
    await s.putMeta(ID, { id: ID, files: [], complete: false });
    await s.putFile(ID, 'card.png', PNG, 'image/png');
    await s.putMeta(ID, { id: ID, files: ['card.png'], complete: true });
    assert.deepEqual(await s.getMeta(ID), { id: ID, files: ['card.png'], complete: true });
    const got = await fetchVia(s, ID, 'card.png');
    assert.equal(got.status, 200);
    assert.match(got.type, /image\/png/);
    assert.ok(got.body.equals(PNG), 'same bytes back');
    assert.equal((await fetchVia(s, ID, 'nope.png')).status, 404);
    assert.deepEqual((await s.allMeta()).map(m => m.id), [ID]);
  });
}

test('blob: private, no random suffix, overwrite allowed for meta, deleted after the retention days', async () => {
  const api = fakeBlob();
  const s = createBlobStorage({ api, retentionDays: 30 });
  await s.putMeta(ID, { id: ID });
  await s.putFile(ID, 'photo-1.jpg', PNG, 'image/jpeg');
  await s.putMeta(ID, { id: ID, files: ['photo-1.jpg'] });
  for (const c of api.calls) {
    assert.match(c.pathname, new RegExp(`^media/${ID}/(meta\\.json|photo-1\\.jpg)$`));
    assert.equal(c.opts.access, 'private');
    assert.equal(c.opts.addRandomSuffix, false);
    assert.equal(c.opts.allowOverwrite, true);
    assert.equal(c.opts.ttlDays, 30);
  }
  assert.equal(api.calls.find(c => c.pathname.endsWith('photo-1.jpg')).opts.contentType, 'image/jpeg');
});

test('blob: lists every session across pages', async () => {
  const api = fakeBlob();
  const s = createBlobStorage({ api });
  const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
  for (const id of ids) { await s.putMeta(id, { id }); await s.putFile(id, 'x.png', PNG, 'image/png'); }
  assert.deepEqual((await s.allMeta()).map(m => m.id).sort(), ids);
});

test('disk: cleanup deletes sessions older than the retention days only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-media-'));
  const s = createDiskStorage({ dir, retentionDays: 30 });
  await s.putMeta('a'.repeat(32), { id: 'a' });
  await s.putMeta('b'.repeat(32), { id: 'b' });
  const old = (Date.now() - 31 * 864e5) / 1000;
  fs.utimesSync(path.join(dir, 'a'.repeat(32)), old, old);
  await s.cleanup();
  assert.deepEqual(fs.readdirSync(dir), ['b'.repeat(32)]);
});

test('choosing the storage: Blob when a store is connected, disk otherwise, none on Vercel without Blob', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-media-'));
  assert.equal(createStorage({ dir, env: {} }).kind, 'disk');
  assert.equal(createStorage({ dir, env: { BLOB_READ_WRITE_TOKEN: 'x' } }).kind, 'blob');
  assert.equal(createStorage({ dir, env: { BLOB_READ_WRITE_TOKEN: 'x', BLOB_ACCESS: 'public' } }).where, 'Vercel Blob (public)');
  assert.equal(createStorage({ dir, env: { VERCEL: '1' } }), null);
});

test('file names: sanitised, and meta.json or dotfiles are never a guest file', () => {
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('card PP#1.png'), 'card_PP_1.png');
  assert.equal(isFileName('meta.json'), false);
  assert.equal(isFileName('.env'), false);
  assert.equal(isFileName('photo-1.jpg'), true);
});
