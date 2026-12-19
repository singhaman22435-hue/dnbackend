const express = require('express');
const router = express.Router();
const { pgPool, getDoc, setDoc, deleteDoc } = require('../middleware/db');

const ALLOWED_MEDIA_MIME = new Set([
  'image/webp',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/avif',
  'image/gif'
]);

const MIME_TO_EXT = {
  'image/webp': '.webp',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/avif': '.avif',
  'image/gif': '.gif'
};

let mediaTablePromise = null;
function ensureMediaTable() {
  if (!pgPool) return Promise.resolve(false);
  if (!mediaTablePromise) {
    mediaTablePromise = pgPool
      .query(
        `CREATE TABLE IF NOT EXISTS dn_media (
          id TEXT PRIMARY KEY,
          mime TEXT NOT NULL,
          data BYTEA NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`
      )
      .then(() => true)
      .catch((err) => {
        console.error('[Media] Failed to ensure dn_media table:', err.message);
        mediaTablePromise = null;
        return false;
      });
  }
  return mediaTablePromise;
}

async function saveMediaBuffer({ id, mime, buffer }) {
  const safeMime = ALLOWED_MEDIA_MIME.has((mime || '').toLowerCase()) ? mime.toLowerCase() : 'image/webp';
  const ext = MIME_TO_EXT[safeMime] || '.webp';

  if (pgPool && (await ensureMediaTable())) {
    await pgPool.query(
      `INSERT INTO dn_media (id, mime, data) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data`,
      [id, safeMime, buffer]
    );
  } else {
    await setDoc('media', id, {
      id,
      mime: safeMime,
      dataBase64: buffer.toString('base64'),
      createdAt: new Date().toISOString()
    });
  }

  return `/api/media/${id}${ext}`;
}

async function getMediaBuffer(rawId) {
  const id = String(rawId || '').replace(/\.(webp|jpg|jpeg|png|avif|gif)$/i, '');
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) return null;

  if (pgPool && (await ensureMediaTable())) {
    const res = await pgPool.query('SELECT mime, data FROM dn_media WHERE id = $1 LIMIT 1', [id]);
    if (res.rows && res.rows[0]) {
      return { mime: res.rows[0].mime, buffer: res.rows[0].data };
    }
  }

  const doc = await getDoc('media', id);
  if (doc && doc.dataBase64) {
    return {
      mime: doc.mime || 'image/webp',
      buffer: Buffer.from(doc.dataBase64, 'base64')
    };
  }
  return null;
}

async function deleteMediaByUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const match = url.match(/\/api\/media\/([a-zA-Z0-9_-]{4,80})(?:\.[a-z0-9]+)?(?:\?|$)/i);
  if (!match) return false;
  const id = match[1];
  try {
    if (pgPool && (await ensureMediaTable())) {
      await pgPool.query('DELETE FROM dn_media WHERE id = $1', [id]);
    }
    await deleteDoc('media', id);
    return true;
  } catch (err) {
    console.warn('[Media] Delete failed:', err.message);
    return false;
  }
}

router.get('/:id', async (req, res) => {
  try {
    const media = await getMediaBuffer(req.params.id);
    if (!media || !media.buffer) {
      return res.status(404).json({ error: 'Media not found' });
    }

    const safeMime = ALLOWED_MEDIA_MIME.has(media.mime) ? media.mime : 'application/octet-stream';
    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Length', media.buffer.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(media.buffer);
  } catch (err) {
    console.error('[Media] Serve error:', err.message);
    res.status(500).json({ error: 'Failed to serve media' });
  }
});

module.exports = {
  router,
  saveMediaBuffer,
  deleteMediaByUrl
};
