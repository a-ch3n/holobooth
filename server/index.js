/**
 * HoloBooth local server.
 *
 * Runs on the booth PC, a small VPS, or as a Vercel function (api/index.js)
 * — anywhere the download links should work off the venue's network. Three
 * responsibilities:
 *
 *   1. Hold the Stripe secret key. The kiosk UI never sees it — it only asks
 *      this server to create and drive PaymentIntents. That is the difference
 *      between a booth you can leave unattended and one you can't.
 *   2. Serve the customer-facing bits: the QR download page, the GIF/photo
 *      files, and the season "dex" that shows which frames someone has
 *      collected.
 *   3. Hold the Google Gemini API key for the "Surprise me" name generator,
 *      same reasoning as Stripe — a browser-executed secret is a published
 *      secret. Gemini's free tier (no credit card) is the point: this is a
 *      nice-to-have for a photo booth, not something worth paying for.
 *
 *   STRIPE_SECRET_KEY=sk_test_... GEMINI_API_KEY=AIza... node server/index.js
 */
const express = require('express');
const cors = require('cors');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const QRCode = require('qrcode');
const { createStorage, safeName, isFileName } = require('./storage');

// booth.config.local.json (gitignored) lets a cloud server go live — reader
// id, simulated: false — without committing any of it to the public repo.
const { readLocal, applyLocal } = require('../electron/local-config');
const CONFIG = applyLocal(
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'booth.config.json'), 'utf8')),
  readLocal(path.join(__dirname, '..', 'config', 'booth.config.local.json')),
);
const PORT = Number(process.env.PORT || 4242);
// On the VPS: 127.0.0.1, so only Caddy (TLS) reaches it. Locally: all
// interfaces, because the M2's phone connects over the LAN.
const HOST = process.env.HOST || '0.0.0.0';
/**
 * e.g. https://203-0-113-5.sslip.io — set when this runs somewhere public.
 * Download links are built from it. On Vercel it defaults to the project's
 * production address, so the links outlive any one deployment.
 */
const PUBLIC_URL = (process.env.PUBLIC_URL
  || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')
).replace(/\/+$/, '') || null;
/**
 * Shared secret the kiosk sends as x-kiosk-key. Everything that creates,
 * cancels or refunds a sale, uploads files or spends API quota needs it.
 * Optional for local dev; required (see the boot check) once PUBLIC_URL is
 * set, because an open /terminal/refund on the internet is not an option.
 */
const KIOSK_KEY = process.env.KIOSK_KEY || null;
const KEY_MISSING = !!(PUBLIC_URL && !KIOSK_KEY);
if (KEY_MISSING && !process.env.VERCEL) {
  console.error('PUBLIC_URL is set but KIOSK_KEY is not — refusing to start with open payment and upload endpoints.');
  process.exit(1);
}
const MEDIA_DIR = process.env.MEDIA_DIR || path.join(__dirname, '..', 'out', 'media');
const RETENTION_DAYS = CONFIG.delivery?.retentionDays || 30;
const PRODUCTS_BY_ID = new Map((CONFIG.pricing?.products || []).map(p => [p.id, p]));

const stripe = process.env.STRIPE_SECRET_KEY
  ? require('stripe')(process.env.STRIPE_SECRET_KEY)
  : null;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || null;
/** Shared secret the companion phone app sends on every request. Per-booth
 *  in a real multi-booth deployment; one value is enough to start. */
const APP_KEY = process.env.COMPANION_APP_KEY || null;

/**
 * Smart reader mode (WisePOS E / S700): the reader has its own internet
 * connection, so this server drives it directly — no phone, no companion
 * app. Registered once with `npm run reader:register`; the env var wins over
 * the config so a second booth can share one config file.
 */
const SMART_READER = CONFIG.payments?.provider === 'stripe-smart-reader';
const SIMULATED = SMART_READER && !!CONFIG.payments?.stripe?.simulated;
// `let`: in simulated mode ensureSimulatedReader() fills this in at boot.
let READER_ID = process.env.STRIPE_READER_ID || CONFIG.payments?.reader?.id || null;

/**
 * payments.stripe.simulated + a test key: find or create a simulated
 * WisePOS E at boot, so testing needs no registration step at all. Test and
 * live mode don't share objects, so a live Location id from the config
 * doesn't exist here — fall back to a dedicated test Location instead.
 */
async function ensureSimulatedReader() {
  if (!SIMULATED || !stripe || READER_ID) return;
  // Simulated readers only exist in test mode: with a live key, simply use
  // the real reader (STRIPE_READER_ID / payments.reader.id).
  if (!process.env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    console.log('  reader:  live key — payments.stripe.simulated ignored, using the real reader');
    return;
  }
  let location = CONFIG.payments?.stripe?.locationId || null;
  if (location) {
    try { await stripe.terminal.locations.retrieve(location); } catch { location = null; }
  }
  if (!location) {
    const TEST_LOCATION = 'HoloBooth (test)';
    const { data } = await stripe.terminal.locations.list({ limit: 100 });
    location = data.find(l => l.display_name === TEST_LOCATION)?.id || (await stripe.terminal.locations.create({
      display_name: TEST_LOCATION,
      address: { line1: '1 Test Street', city: 'San Francisco', state: 'CA', postal_code: '94103', country: 'US' },
    })).id;
  }
  const { data: readers } = await stripe.terminal.readers.list({ location, device_type: 'simulated_wisepos_e', limit: 1 });
  const reader = readers[0] || await stripe.terminal.readers.create({
    registration_code: 'simulated-wpe', label: 'HoloBooth simulated reader', location,
  });
  READER_ID = reader.id;
}

/**
 * M2 reader sessions. The phone (not this server) drives the reader over
 * Bluetooth — this server only ever creates the PaymentIntent, hands the
 * phone whatever it needs to collect it, and tracks the result. keyed by
 * PaymentIntent id; pendingByBooth points each boothId at its one open one.
 */
const terminalSessions = new Map();
const pendingByBooth = new Map();
const STALE_SESSION_MS = 3 * 60 * 1000;

/**
 * Stripe product/price ids from `npm run stripe:sync` (tools/stripe-sync-catalog.mjs).
 * Optional: the QR checkout falls back to an inline price_data line item
 * when this hasn't been run yet, so a fresh clone still works end to end.
 */
const CATALOG_PATH = path.join(__dirname, '..', 'out', 'stripe-catalog.json');
let STRIPE_CATALOG = {};
try { STRIPE_CATALOG = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')); } catch { /* not synced yet */ }

/**
 * The price a customer pays comes from booth.config.json, never from the
 * request body — the kiosk sends a productId, and this is the only place
 * that turns it into an amount, so a tampered client can't discount itself.
 */
function requireProduct(req, res) {
  const product = PRODUCTS_BY_ID.get(req.body?.productId);
  if (!product) {
    res.status(400).json({ error: `Unknown productId: ${req.body?.productId}` });
    return null;
  }
  // The kiosk and a cloud server each read their own copy of the config. If a
  // price was changed on one and not the other, stop before the reader shows
  // the customer a different number than the screen did.
  const shown = req.body?.expectedAmount;
  if (shown != null && Number(shown) !== product.amount) {
    res.status(409).json({ error: `Price mismatch: the kiosk shows ${shown} but the server charges ${product.amount} for ${product.id} — update config/booth.config.json on the server.` });
    return null;
  }
  return product;
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || null;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';

/** Guests' photos: this machine's disk, or Vercel Blob (server/storage.js). null = none usable (Vercel without a Blob store). */
const storage = createStorage({ dir: MEDIA_DIR, retentionDays: RETENTION_DAYS });

const app = express();
app.use(cors());

// On Vercel a missing key can't stop the process, so every request says what to fix.
if (KEY_MISSING) {
  app.use((_req, res) => res.status(503).json({ error: 'KIOSK_KEY is not set. Vercel → this project → Settings → Environment Variables: add KIOSK_KEY (any long random text), then redeploy.' }));
}

/**
 * Stripe webhooks need the raw request body to verify the signature, so this
 * has to be mounted before the app-wide express.json() below swallows it.
 */
app.post('/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  if (!stripe) return res.status(503).end();
  let event;
  try {
    event = STRIPE_WEBHOOK_SECRET
      ? stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET)
      : JSON.parse(req.body);
  } catch (e) {
    console.error('[webhook] signature check failed:', e.message);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }

  let pi = event.data?.object;
  const boothSession = pi?.id && terminalSessions.get(pi.id);
  if (boothSession && !STRIPE_WEBHOOK_SECRET) {
    // Unsigned, so anyone who can reach this URL could post "succeeded" for
    // a pending sale and get a free print. Believe Stripe, not the body.
    try { pi = await stripe.paymentIntents.retrieve(pi.id, { expand: ['latest_charge'] }); } catch { return res.status(400).end(); }
    const real = { succeeded: 'payment_intent.succeeded', canceled: 'payment_intent.canceled' }[pi.status];
    if (event.type !== real && !(event.type === 'payment_intent.payment_failed' && pi.status === 'requires_payment_method' && pi.last_payment_error)) {
      return res.json({ received: true, ignored: 'does not match Stripe' });
    }
  }
  if (boothSession) {
    if (event.type === 'payment_intent.succeeded') {
      boothSession.status = 'paid';
      const charge = pi.charges?.data?.[0] || (typeof pi.latest_charge === 'object' ? pi.latest_charge : null);
      const card = charge?.payment_method_details?.card_present;
      if (card) { boothSession.brand = card.brand; boothSession.last4 = card.last4; }
      if (pendingByBooth.get(boothSession.boothId) === pi.id) pendingByBooth.delete(boothSession.boothId);
    } else if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
      boothSession.status = 'failed';
      boothSession.error = pi.last_payment_error?.message || 'Payment failed';
      if (pendingByBooth.get(boothSession.boothId) === pi.id) pendingByBooth.delete(boothSession.boothId);
    }
  }
  res.json({ received: true });
});

// 40 MB is for the kiosk's photo upload only, and only after its key checks
// out (see POST /media) — nobody else gets to make this server parse that much.
const jsonMedia = express.json({ limit: '40mb' });
const jsonSmall = express.json({ limit: '1mb' });
app.use((req, res, next) => (req.path === '/media' ? next() : jsonSmall(req, res, next)));

/* =============================================================== health */

app.get('/health', (_req, res) => res.json({
  ok: true,
  stripe: !!stripe,
  stripeCatalogSynced: Object.keys(STRIPE_CATALOG).length,
  ai: !!GEMINI_API_KEY,
  storage: storage ? storage.kind : 'NONE — connect a Vercel Blob store',
  provider: CONFIG.payments?.provider,
  reader: SMART_READER ? READER_ID : undefined,
  season: CONFIG.collection?.seasonId,
  uptime: process.uptime(),
}));

/** For `npm run connect-server`: 200 when the booth's kiosk key is right, 401 when not. */
app.get('/key-check', requireKioskKey, (_req, res) => res.json({ ok: true, storage: storage ? storage.kind : null }));

/* ========================================================= ai name gen */

/**
 * "Surprise me" character names, via Google's Gemini API — free tier, no
 * credit card required (see https://ai.google.dev/gemini-api/docs/pricing).
 * The kiosk's own word-list generator is the default and the fallback —
 * this only makes the result more varied when a key is configured and the
 * venue's connection answers in time. Never required for the booth to work.
 */
app.post('/ai/name', requireKioskKey, async (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(503).json({ error: 'GEMINI_API_KEY is not set on the server.' });
  }
  const theme = String(req.body?.theme || '').replace(/[^a-z ]/gi, '').slice(0, 40);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
    const r = await fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: 'Invent one short, fun two-word trading-card character alias'
              + (theme ? ` with a ${theme} energy vibe` : '')
              + '. Style: a superhero nickname, e.g. "Blaze Fox" or "Cosmic Drift". '
              + 'Reply with ONLY the two words — no quotes, no punctuation, no explanation.',
          }],
        }],
        // Generous headroom: some Gemini models spend part of the token
        // budget "thinking" before the visible answer, so a tight budget can
        // come back empty. The two-word answer itself needs almost none of it.
        generationConfig: { maxOutputTokens: 200 },
      }),
    });
    if (!r.ok) throw new Error(`Gemini API ${r.status}`);
    const data = await r.json();
    const raw = (data.candidates || []).flatMap(c => c.content?.parts || []).map(p => p.text || '').join('');
    const words = raw.replace(/[^a-zA-Z' -]/g, '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    const name = words.join(' ').slice(0, 24);
    if (!name) throw new Error('empty response');
    res.json({ name });
  } catch (e) {
    res.status(502).json({ error: e.name === 'AbortError' ? 'timed out' : e.message });
  } finally {
    clearTimeout(timer);
  }
});

/* ============================================ stripe terminal (M2 + phone) */

/**
 * An M2 reader is Bluetooth-only — this server never talks to it directly.
 * A phone running the Stripe Terminal SDK pairs with the M2 over Bluetooth,
 * polls this server for the sale it should collect, and drives the reader
 * itself. This server's whole job is: decide the price, create the
 * PaymentIntent, hand it to whichever phone asks, and track the result —
 * exactly the same "the client never sets its own price" rule the QR and
 * card-catalog flows already follow (see requireProduct above).
 */

function requireStripe(res) {
  if (!stripe) {
    res.status(503).json({ error: 'STRIPE_SECRET_KEY is not set on the server.' });
    return false;
  }
  return true;
}

/** The kiosk sends this on every call it makes; see KIOSK_KEY. */
function requireKioskKey(req, res, next) {
  if (!KIOSK_KEY) return next();
  const given = Buffer.from(String(req.get('x-kiosk-key') || ''));
  const want = Buffer.from(KIOSK_KEY);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'bad or missing x-kiosk-key' });
  }
  next();
}

/** The companion app sends this on every call; keeps randoms from polling client secrets off your booth. */
function requireAppKey(req, res, next) {
  if (!APP_KEY) return next(); // no key configured — fine for local dev, set COMPANION_APP_KEY for a real event
  if (req.get('x-app-key') !== APP_KEY) return res.status(401).json({ error: 'bad or missing x-app-key' });
  next();
}

/** Terminal SDKs (the phone's, in this setup) exchange this for a session. Kept server-side by design. */
app.post('/terminal/connection_token', requireAppKey, async (_req, res) => {
  if (!requireStripe(res)) return;
  try {
    const token = await stripe.terminal.connectionTokens.create();
    res.json({ secret: token.secret });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** HoloBooth creates the sale here — a productId and a boothId, never an amount. */
app.post('/sessions', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  const product = requireProduct(req, res);
  if (!product) return;
  const { boothId, metadata = {} } = req.body;
  if (!boothId) return res.status(400).json({ error: 'boothId is required' });
  if (SMART_READER && !READER_ID) {
    return res.status(503).json({ error: 'No smart reader registered — run `npm run reader:register` and set payments.reader.id.' });
  }
  const currency = CONFIG.booth?.currency || 'usd';
  let pi;
  try {
    pi = await stripe.paymentIntents.create({
      amount: product.amount,
      currency,
      description: `${product.name} — HoloBooth`,
      metadata: { productId: product.id, boothId, ...metadata },
      payment_method_types: ['card_present'],
      // M2: capture only once the phone confirms the tap. A smart reader has
      // no phone step in between, so let Stripe capture the moment it's approved.
      capture_method: SMART_READER ? 'automatic' : 'manual',
    });
    terminalSessions.set(pi.id, {
      boothId, productId: product.id, amount: product.amount, currency,
      status: 'pending', createdAt: Date.now(),
    });
    pendingByBooth.set(boothId, pi.id);

    // Puts the amount on the reader's own screen and waits for a tap there.
    if (SMART_READER) await stripe.terminal.readers.processPaymentIntent(READER_ID, { payment_intent: pi.id });

    res.json({ sessionId: pi.id, amount: product.amount });
  } catch (e) {
    // Reader offline or busy with a previous sale: don't leave an orphaned
    // PaymentIntent sitting in pendingByBooth for the next customer.
    if (pi) {
      stripe.paymentIntents.cancel(pi.id).catch(() => {});
      terminalSessions.delete(pi.id);
      if (pendingByBooth.get(boothId) === pi.id) pendingByBooth.delete(boothId);
    }
    res.status(500).json({ error: e.message });
  }
});

/** The companion app polls this to find the sale it should collect on the M2. */
app.get('/booths/:boothId/pending', requireAppKey, async (req, res) => {
  if (!requireStripe(res)) return;
  const id = pendingByBooth.get(req.params.boothId);
  if (!id) return res.json({ pending: null });
  try {
    const pi = await stripe.paymentIntents.retrieve(id);
    if (!['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) {
      // Already collected (or dead) by the time this poll landed — nothing left to hand out.
      pendingByBooth.delete(req.params.boothId);
      return res.json({ pending: null });
    }
    res.json({ pending: { id: pi.id, amount: pi.amount, currency: pi.currency, clientSecret: pi.client_secret } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** HoloBooth polls this — same shape as the QR flow's session poll — until status flips to "paid". */
app.get('/sessions/:id', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  const cached = terminalSessions.get(req.params.id);
  try {
    const pi = await stripe.paymentIntents.retrieve(req.params.id);
    const card = pi.charges?.data?.[0]?.payment_method_details?.card_present;
    let status = cached?.status === 'paid' || pi.status === 'succeeded' ? 'paid'
      : cached?.status === 'failed' || pi.status === 'canceled' ? 'failed'
      : 'pending';
    let error = cached?.error || pi.last_payment_error?.message || null;

    // A decline on a smart reader leaves the PaymentIntent reusable
    // (requires_payment_method), not failed — the reader's action is what
    // actually reports it, so this works with or without webhooks set up.
    if (SMART_READER && status === 'pending') {
      const reader = await stripe.terminal.readers.retrieve(READER_ID);
      const action = reader.action;
      if (action?.process_payment_intent?.payment_intent === pi.id && action.status === 'failed') {
        status = 'failed';
        error = action.failure_message || 'Card declined';
      }
    }

    res.json({
      id: pi.id, status, amount: pi.amount, error,
      brand: cached?.brand || card?.brand || null,
      last4: cached?.last4 || card?.last4 || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * The companion app calls this right after the Terminal SDK confirms the
 * tap on the M2 (which brings a manual-capture PaymentIntent to
 * requires_capture, not all the way to succeeded). The payment_intent.
 * succeeded webhook above is the belt-and-suspenders path if the phone
 * loses its connection before this call lands.
 */
app.post('/sessions/:id/capture', requireAppKey, async (req, res) => {
  if (!requireStripe(res)) return;
  try {
    const pi = await stripe.paymentIntents.capture(req.params.id);
    const session = terminalSessions.get(req.params.id);
    if (session) {
      session.status = 'paid';
      const card = pi.charges?.data?.[0]?.payment_method_details?.card_present;
      if (card) { session.brand = card.brand; session.last4 = card.last4; }
      if (pendingByBooth.get(session.boothId) === req.params.id) pendingByBooth.delete(session.boothId);
    }
    res.json({ status: pi.status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Takes an abandoned sale off the smart reader's screen — only if the reader
 * is still showing *that* sale. A late cancel (or the stale sweep below)
 * must never wipe the next customer's amount mid-tap. No-op in M2 mode.
 */
async function clearReader(piId) {
  if (!SMART_READER || !READER_ID) return;
  try {
    const reader = await stripe.terminal.readers.retrieve(READER_ID);
    if (reader.action?.process_payment_intent?.payment_intent !== piId) return;
    await stripe.terminal.readers.cancelAction(READER_ID);
  } catch { /* already idle, or reader offline — nothing to clear */ }
}

/** Customer walked away, or HoloBooth timed out waiting — free up the booth for the next one. */
app.post('/sessions/:id/cancel', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  const session = terminalSessions.get(req.params.id);
  try {
    await clearReader(req.params.id);
    const canceled = await stripe.paymentIntents.cancel(req.params.id).catch(() => null);
    // Cancel loses the race against a card that was just approved: then the
    // sale went through and must be reported as paid, not as cancelled.
    const pi = canceled || await stripe.paymentIntents.retrieve(req.params.id, { expand: ['latest_charge'] }).catch(() => null);
    if (pi?.status === 'succeeded') {
      if (session) {
        session.status = 'paid';
        const card = pi.latest_charge?.payment_method_details?.card_present;
        if (card) { session.brand = card.brand; session.last4 = card.last4; }
        if (pendingByBooth.get(session.boothId) === req.params.id) pendingByBooth.delete(session.boothId);
      }
      return res.json({ ok: true, paid: true, brand: session?.brand || null, last4: session?.last4 || null });
    }
    if (session) {
      session.status = 'failed';
      session.error = 'cancelled';
      if (pendingByBooth.get(session.boothId) === req.params.id) pendingByBooth.delete(session.boothId);
    }
    res.json({ ok: true });
  } catch (e) { res.status(200).json({ ok: false, error: e.message }); }
});

/** Nobody walks away cleanly every time — sweep sessions a customer abandoned mid-tap. */
setInterval(() => {
  const cutoff = Date.now() - STALE_SESSION_MS;
  for (const [id, session] of terminalSessions) {
    if (session.status === 'pending' && session.createdAt < cutoff) {
      if (stripe) clearReader(id);
      stripe?.paymentIntents.cancel(id).catch(() => {});
      session.status = 'failed';
      session.error = 'timed out';
      if (pendingByBooth.get(session.boothId) === id) pendingByBooth.delete(session.boothId);
    }
  }
}, 30000).unref();

/** Refund the last sale — the operator panel's "print jammed, give it back" button. */
app.post('/terminal/refund', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  try {
    const refund = await stripe.refunds.create({ payment_intent: req.body.paymentIntentId });
    res.json({ id: refund.id, status: refund.status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Test mode only: "tap" a card on a simulated smart reader (one registered
 * with registration code `simulated-wpe`), so the whole kiosk flow can be
 * run before the hardware arrives. Pass { card: '4000000000000002' } to
 * simulate a decline instead. Refuses outright with a live key.
 */
app.post('/terminal/simulate-tap', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  if (!process.env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    return res.status(403).json({ error: 'simulate-tap only works with a test-mode key.' });
  }
  if (!READER_ID) return res.status(400).json({ error: 'No reader id configured.' });
  try {
    const cardNumber = req.body?.card;
    const reader = await stripe.testHelpers.terminal.readers.presentPaymentMethod(
      READER_ID, cardNumber ? { card_present: { number: cardNumber } } : {});
    res.json({ action: reader.action?.status || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ================================================== qr checkout (phone) */

const sessions = new Map();

app.post('/checkout/session', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  const product = requireProduct(req, res);
  if (!product) return;
  const { meta } = req.body;
  const cataloged = STRIPE_CATALOG[product.id];
  try {
    const s = await stripe.checkout.sessions.create({
      mode: 'payment',
      // Prefer the synced catalog Price so the sale shows up in Stripe
      // against a real Product (see tools/stripe-sync-catalog.mjs); fall
      // back to an inline line item if `npm run stripe:sync` hasn't run yet.
      line_items: [cataloged
        ? { price: cataloged.stripePriceId, quantity: 1 }
        : {
            price_data: {
              currency: CONFIG.booth?.currency || 'usd',
              product_data: { name: `HoloBooth — ${product.name}` },
              unit_amount: product.amount,
            },
            quantity: 1,
          }],
      metadata: { productId: product.id, ...meta },
      // The customer's phone lands here after paying, so it has to be a
      // public address when there is one (a local 127.0.0.1 page won't load
      // on their phone — the payment still completes either way).
      success_url: `${PUBLIC_URL || `${req.protocol}://${req.get('host')}`}/checkout/done`,
      cancel_url: `${PUBLIC_URL || `${req.protocol}://${req.get('host')}`}/checkout/done`,
    });
    sessions.set(s.id, { paid: false, createdAt: Date.now() });
    res.json({ sessionId: s.id, url: s.url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/checkout/session/:id', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  try {
    const s = await stripe.checkout.sessions.retrieve(req.params.id);
    res.json({ paid: s.payment_status === 'paid', expired: s.status === 'expired', paymentIntentId: s.payment_intent || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Kills a QR checkout link (customer paid on the reader instead, or walked
 * away) so it can't be paid afterwards. If it was paid in the meantime, the
 * expire fails and this says so — the kiosk then refunds the duplicate.
 */
app.post('/checkout/session/:id/expire', requireKioskKey, async (req, res) => {
  if (!requireStripe(res)) return;
  await stripe.checkout.sessions.expire(req.params.id).catch(() => {});
  try {
    const s = await stripe.checkout.sessions.retrieve(req.params.id);
    res.json({ paid: s.payment_status === 'paid', expired: s.status === 'expired', paymentIntentId: s.payment_intent || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/checkout/done', (_req, res) =>
  res.send('<h2 style="font:600 22px system-ui;text-align:center;margin-top:20vh">All set — look back at the booth.</h2>'));

/* ================================================================ media */

/**
 * The download link's id is the only thing standing between a stranger and
 * someone's photos (often kids, at a party booth), so it's 128 random bits
 * — not guessable by scanning. Older 8-character ids still resolve. Anything
 * else is rejected before it gets near a filesystem path: an id is spliced
 * into one, and `../` in it would otherwise read files outside MEDIA_DIR.
 */
const MEDIA_ID = /^[a-f0-9]{8,32}$/;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

async function readMeta(id) {
  if (!MEDIA_ID.test(id) || !storage) return null;
  return storage.getMeta(id);
}

const noStorage = res => res.status(503).json({ error: 'No photo storage: on Vercel, connect a Blob store to this project (Storage → Create → Blob), then redeploy.' });

/**
 * Upload, one file per request (Vercel caps a request at 4.5 MB, and a
 * session is more than that):
 *   POST /media/session  { card, collectorId, files: [names] } → { id, url }
 *   PUT  /media/<id>/<name>   the file's bytes, with its content-type
 *   POST /media/<id>/done     { files: [names] } — the page lists them from here
 */
app.post('/media/session', requireKioskKey, async (req, res) => {
  if (!storage) return noStorage(res);
  const { collectorId = null, card = null } = req.body || {};
  const id = crypto.randomBytes(16).toString('hex');
  try {
    await storage.putMeta(id, { id, collectorId, card, files: [], complete: false, at: new Date().toISOString() });
    res.json({ id, url: `${downloadBase(req)}/${id}` });
  } catch (e) { res.status(500).json({ error: `storage: ${e.message}` }); }
});

app.put('/media/:id/:file', requireKioskKey, express.raw({ type: () => true, limit: '20mb' }), async (req, res) => {
  if (!storage) return noStorage(res);
  const name = safeName(req.params.file);
  if (!MEDIA_ID.test(req.params.id) || !isFileName(name)) return res.status(400).json({ error: 'bad id or file name' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'empty file' });
  const meta = await readMeta(req.params.id);
  if (!meta) return res.status(404).json({ error: 'no such upload; start with POST /media/session' });
  try {
    await storage.putFile(req.params.id, name, req.body, req.get('content-type') || 'application/octet-stream');
    res.json({ ok: true, name, bytes: req.body.length });
  } catch (e) { res.status(500).json({ error: `storage: ${e.message}` }); }
});

app.post('/media/:id/done', requireKioskKey, async (req, res) => {
  if (!storage) return noStorage(res);
  const meta = await readMeta(req.params.id);
  if (!meta) return res.status(404).json({ error: 'no such upload' });
  const files = [...new Set((req.body?.files || []).map(safeName).filter(isFileName))];
  try {
    await storage.putMeta(meta.id, { ...meta, files, complete: true });
    res.json({ id: meta.id, url: `${downloadBase(req)}/${meta.id}`, files });
  } catch (e) { res.status(500).json({ error: `storage: ${e.message}` }); }
});

/** Older kiosks: the whole session in one JSON request (too big for Vercel; fine on a VPS). */
app.post('/media', requireKioskKey, jsonMedia, async (req, res) => {
  if (!storage) return noStorage(res);
  const { files = [], collectorId = null, card = null } = req.body;
  const id = crypto.randomBytes(16).toString('hex');
  const saved = [];
  try {
    for (const f of files) {
      const name = safeName(f.name);
      if (!isFileName(name)) continue;
      const [head, b64 = ''] = String(f.dataUrl).split(',');
      await storage.putFile(id, name, Buffer.from(b64, 'base64'), (head.match(/^data:([^;,]+)/) || [])[1] || 'application/octet-stream');
      saved.push(name);
    }
    await storage.putMeta(id, { id, collectorId, card, files: saved, complete: true, at: new Date().toISOString() });
  } catch (e) { return res.status(500).json({ error: `storage: ${e.message}` }); }
  res.json({ id, url: `${downloadBase(req)}/${id}`, files: saved });
});

/**
 * Where a customer's phone can fetch their photos. The cloud server's public
 * URL when there is one. Otherwise never 127.0.0.1 — on a phone that means
 * the phone itself — but this PC's Wi-Fi/LAN address, which works for phones
 * on the same network as the booth.
 */
const isLoopback = u => /\/\/(127\.|localhost\b|\[::1\])/i.test(u || '');
function lanAddress() {
  const virtual = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker|Loopback|utun|tailscale|zerotier/i;
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (virtual.test(name)) continue;
    for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) found.push(a.address);
  }
  return found.find(a => a.startsWith('192.168.')) || found.find(a => a.startsWith('10.'))
    || found.find(a => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) || found[0] || null;
}
function downloadBase(req) {
  if (PUBLIC_URL) return `${PUBLIC_URL}/d`;
  const configured = CONFIG.delivery?.downloadBaseUrl;
  if (configured && !isLoopback(configured)) return configured.replace(/\/+$/, '');
  const lan = lanAddress();
  return lan ? `http://${lan}:${PORT}/d` : `${req.protocol}://${req.get('host')}/d`;
}


app.get('/d/:id', async (req, res) => {
  const meta = await readMeta(req.params.id).catch(() => null);
  if (!meta) return res.status(404).send('This link has expired.');
  if (meta.complete === false) {
    return res.send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="4">'
      + '<body style="margin:0;background:#0d0f14;color:#e8ecf4;font:600 20px system-ui;text-align:center;padding-top:30vh">Your photos are still uploading…</body>');
  }
  const items = meta.files.map(f =>
    `<a class="tile" href="/d/${meta.id}/${f}" download>
       ${/\.(png|jpg|gif)$/i.test(f) ? `<img src="/d/${meta.id}/${f}" alt="">` : ''}
       <span>${f}</span></a>`).join('');
  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your HoloBooth pull</title>
  <style>
    body{margin:0;background:#0d0f14;color:#e8ecf4;font:16px/1.5 system-ui,-apple-system,sans-serif;padding:24px}
    h1{font-size:20px;margin:0 0 4px} p{color:#98a2b8;margin:0 0 20px;font-size:14px}
    .grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(150px,1fr))}
    .tile{display:block;background:#171b24;border:1px solid #262c3a;border-radius:14px;padding:10px;
          color:#cbd3e2;text-decoration:none;text-align:center;font-size:12px}
    .tile img{width:100%;border-radius:8px;display:block;margin-bottom:8px}
    .card{background:#171b24;border:1px solid #262c3a;border-radius:14px;padding:14px;margin-bottom:18px}
    b{color:#ffd76e}
  </style>
  <h1>Your pull is ready</h1>
  <p>Tap any image to save it. Links expire after ${RETENTION_DAYS} days.</p>
  ${meta.card ? `<div class="card">${esc(meta.card.rarityLabel)} · <b>${esc(meta.card.serial)}</b><br>${esc(meta.card.seasonId)}</div>` : ''}
  <div class="grid">${items}</div>`);
});

app.get('/d/:id/:file', async (req, res) => {
  const meta = await readMeta(req.params.id).catch(() => null);
  // Only files the kiosk actually uploaded — never meta.json, which holds
  // collector ids, and never anything a crafted name might point at.
  if (!meta || !meta.files.includes(req.params.file)) return res.sendStatus(404);
  try { await storage.sendFile(res, meta.id, req.params.file); } catch { if (!res.headersSent) res.sendStatus(502); }
});

app.get('/qr', async (req, res) => {
  try {
    const png = await QRCode.toBuffer(String(req.query.url || ''), { width: 512, margin: 1 });
    res.type('png').send(png);
  } catch (e) { res.status(400).send(e.message); }
});

/* ================================================================== dex */

/** "Collect them all" — what this collector has pulled this season. */
app.get('/dex', requireKioskKey, async (req, res) => {
  const who = req.query.id;
  const rows = [];
  for (const m of storage ? await storage.allMeta().catch(() => []) : []) {
    if (who && m.collectorId !== who) continue;
    if (m.card) rows.push(m.card);
  }
  const owned = new Set(rows.map(r => r.frameId));
  res.json({ collectorId: who || null, owned: [...owned], count: owned.size, cards: rows });
});

/* ========================================================= start / export */

/**
 * `node server/index.js` (booth PC, VPS): listen, and clean up old photos.
 * Vercel (api/index.js) imports the app instead and handles each request
 * itself; Vercel Blob deletes old photos on its own (ttlDays).
 */
if (require.main === module) {
  setInterval(() => storage?.cleanup(), 6 * 3600e3).unref();
  ensureSimulatedReader()
    .catch(e => console.error(`  reader:  simulated setup failed — ${e.message}`))
    .finally(() => app.listen(PORT, HOST, () => {
      console.log(`HoloBooth server on http://127.0.0.1:${PORT}${HOST === '127.0.0.1' ? ' (local only — behind Caddy)' : ''}`);
      console.log(`  public:  ${PUBLIC_URL || `none — download QR codes use http://${lanAddress() || '127.0.0.1'}:${PORT} (phones on this Wi-Fi only)`}`);
      console.log(`  kiosk:   ${KIOSK_KEY ? 'x-kiosk-key required' : 'open (no KIOSK_KEY set)'}`);
      console.log(`  stripe:  ${stripe ? 'configured' : 'NOT configured (set STRIPE_SECRET_KEY)'}`);
      if (SMART_READER) {
        console.log(`  reader:  ${READER_ID ? `${READER_ID}${SIMULATED ? ' (simulated — press T/D on the pay screen)' : ''}` : 'NOT registered — run `npm run reader:register`'}`);
      }
      console.log(`  catalog: ${Object.keys(STRIPE_CATALOG).length ? `${Object.keys(STRIPE_CATALOG).length} products synced` : 'not synced — run `npm run stripe:sync`'}`);
      console.log(`  media:   ${storage ? storage.where : 'none'}`);
    }));
}

module.exports = app;
