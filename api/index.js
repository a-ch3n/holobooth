/**
 * Vercel function: the whole HoloBooth server (server/index.js) as one
 * function, so the Vercel project serves the guests' download pages, the
 * QR codes and Stripe QR checkout, with photos in Vercel Blob
 * (server/storage.js). vercel.json routes /media, /d, /qr, /checkout, /ai,
 * /webhooks and /health here; everything else stays the static booth.
 *
 * Environment variables (Vercel → Settings → Environment Variables):
 *   KIOSK_KEY              required: the booth sends it with every upload/sale
 *   STRIPE_SECRET_KEY      for payments (sk_live_… / sk_test_…)
 *   BLOB_READ_WRITE_TOKEN  added by Vercel when a Blob store is connected
 *   BLOB_ACCESS            "public" only if the Blob store was created public
 *   PUBLIC_URL             optional: a custom domain for the download links
 */
module.exports = require('../server/index.js');
