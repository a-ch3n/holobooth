/**
 * storage.js — where the guests' photos live, behind one small interface.
 *
 *   disk:  a folder on this machine (MEDIA_DIR): the booth PC or a VPS.
 *   blob:  Vercel Blob, when the server runs as a Vercel function (no disk
 *          there) or anywhere BLOB_READ_WRITE_TOKEN is set. Private by
 *          default: files are only reachable through this server's
 *          unguessable /d/<id> links, never by a public storage URL. Each
 *          file is deleted by Vercel after `retentionDays` (ttlDays).
 *
 * Layout (both): <id>/meta.json + one file per item. `id` is checked by the
 * caller (128 random bits, hex) and names are sanitised here, so nothing a
 * request sends can reach outside its own folder.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const safeName = n => String(n).replace(/[^a-z0-9._-]/gi, '_');
const isFileName = n => !!n && n !== 'meta.json' && !n.startsWith('.');

function createDiskStorage({ dir, retentionDays = 30 }) {
  fs.mkdirSync(dir, { recursive: true });
  const at = (id, name = '') => path.join(dir, id, name);
  return {
    kind: 'disk',
    where: dir,
    async putFile(id, name, buffer) {
      fs.mkdirSync(at(id), { recursive: true });
      fs.writeFileSync(at(id, name), buffer);
    },
    async putMeta(id, meta) {
      fs.mkdirSync(at(id), { recursive: true });
      fs.writeFileSync(at(id, 'meta.json'), JSON.stringify(meta, null, 2));
    },
    async getMeta(id) {
      try { return JSON.parse(fs.readFileSync(at(id, 'meta.json'), 'utf8')); } catch { return null; }
    },
    async sendFile(res, id, name) {
      const file = at(id, name);
      if (!fs.existsSync(file)) return res.sendStatus(404);
      res.sendFile(file);
    },
    async allMeta() {
      const out = [];
      for (const id of fs.readdirSync(dir)) {
        try { out.push(JSON.parse(fs.readFileSync(at(id, 'meta.json'), 'utf8'))); } catch {}
      }
      return out;
    },
    /** Deletes sessions older than retentionDays. Blob does this itself (ttlDays). */
    async cleanup(now = Date.now()) {
      const cutoff = now - retentionDays * 864e5;
      for (const id of fs.readdirSync(dir)) {
        try { if (fs.statSync(at(id)).mtimeMs < cutoff) fs.rmSync(at(id), { recursive: true, force: true }); } catch {}
      }
    },
  };
}

/**
 * @param {object} o
 * @param {object} [o.api]  the @vercel/blob module (injectable for tests)
 * @param {'private'|'public'} [o.access]  must match how the Blob store was created
 */
function createBlobStorage({ api = require('@vercel/blob'), access = 'private', retentionDays = 30 } = {}) {
  const key = (id, name) => `media/${id}/${name}`;
  const put = (pathname, body, contentType) => api.put(pathname, body, {
    access, contentType, addRandomSuffix: false, allowOverwrite: true,
    ttlDays: Math.max(1, Math.min(730, Math.round(retentionDays))),
  });
  const read = async pathname => {
    try { return await api.get(pathname, { access }); } catch (e) { if (/not.?found/i.test(e?.name || e?.message || '')) return null; throw e; }
  };
  return {
    kind: 'blob',
    where: `Vercel Blob (${access})`,
    async putFile(id, name, buffer, contentType) { await put(key(id, name), buffer, contentType); },
    async putMeta(id, meta) { await put(key(id, 'meta.json'), JSON.stringify(meta), 'application/json'); },
    async getMeta(id) {
      const r = await read(key(id, 'meta.json'));
      if (!r || r.statusCode !== 200 || !r.stream) return null;
      try { return JSON.parse(await new Response(r.stream).text()); } catch { return null; }
    },
    async sendFile(res, id, name) {
      const r = await read(key(id, name));
      if (!r || r.statusCode !== 200 || !r.stream) return res.sendStatus(404);
      res.set('content-type', r.blob.contentType || 'application/octet-stream');
      if (r.blob.size != null) res.set('content-length', String(r.blob.size));
      res.set('cache-control', 'private, max-age=3600');
      Readable.fromWeb(r.stream).pipe(res);
    },
    async allMeta() {
      const out = [];
      let cursor;
      do {
        const page = await api.list({ prefix: 'media/', cursor, limit: 1000 });
        for (const b of page.blobs.filter(b => b.pathname.endsWith('/meta.json'))) {
          const m = await this.getMeta(b.pathname.split('/')[1]);
          if (m) out.push(m);
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return out;
    },
    async cleanup() { /* Vercel deletes each file after ttlDays */ },
  };
}

/** Blob when a Blob store is connected (BLOB_READ_WRITE_TOKEN / BLOB_STORE_ID), else the disk. */
function createStorage({ dir, retentionDays, env = process.env } = {}) {
  if (env.BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID) {
    return createBlobStorage({ access: env.BLOB_ACCESS === 'public' ? 'public' : 'private', retentionDays });
  }
  if (env.VERCEL) return null; // no writable disk on Vercel: the routes say to connect a Blob store
  return createDiskStorage({ dir, retentionDays });
}

module.exports = { createStorage, createDiskStorage, createBlobStorage, safeName, isFileName };
