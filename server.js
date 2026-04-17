/**
 * RahoFree ERP — WhatsApp Web Bridge
 * Uses @whiskeysockets/baileys (free, open-source)
 */

const express = require('express');
const cors    = require('cors');
const QRCode  = require('qrcode');
const fse     = require('fs-extra');
const path    = require('path');
const pino    = require('pino');

let makeWASocket, DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore;
try {
  const baileys = require('@whiskeysockets/baileys');
  makeWASocket                = baileys.default;
  DisconnectReason            = baileys.DisconnectReason;
  useMultiFileAuthState       = baileys.useMultiFileAuthState;
  makeCacheableSignalKeyStore = baileys.makeCacheableSignalKeyStore;
} catch(e) {
  console.error('Baileys load error:', e.message);
}

const app     = express();
const PORT    = process.env.PORT || 3001;
const API_KEY = process.env.API_KEY || 'rahofree_wa_secret_2026';

app.use(express.json({ limit: '50mb' }));
app.use(cors());

const sessions    = {};
const SESSIONS_DIR = path.join(__dirname, 'sessions');
fse.ensureDirSync(SESSIONS_DIR);

// ── Auth ─────────────────────────────────────────────────────
function auth(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.key;
  if (key !== API_KEY) return res.status(401).json({ success: false, message: 'Unauthorized' });
  next();
}

// ── Format phone ──────────────────────────────────────────────
function formatJid(phone) {
  let num = String(phone).replace(/\D/g, '');
  if (num.startsWith('0')) num = '91' + num.slice(1);
  if (!num.startsWith('91') && num.length === 10) num = '91' + num;
  return num + '@s.whatsapp.net';
}

// ── Create session ────────────────────────────────────────────
async function createSession(companyId) {
  const id = String(companyId);
  if (sessions[id]?.status === 'connected') return sessions[id];
  if (sessions[id]?.status === 'connecting' || sessions[id]?.status === 'qr_ready') return sessions[id];

  const authDir = path.join(SESSIONS_DIR, `company_${id}`);
  fse.ensureDirSync(authDir);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  const logger = pino({ level: 'silent' });
  const sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    printQRInTerminal: false,
    logger,
    browser: ['RahoFree ERP', 'Chrome', '1.0.0'],
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 30000,
    keepAliveIntervalMs: 15000,
    retryRequestDelayMs: 2000,
  });

  sessions[id] = { sock, status: 'connecting', qr: null, qrDataUrl: null, authDir, phone: null, name: null };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      try {
        sessions[id].qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        sessions[id].qr        = qr;
        sessions[id].status    = 'qr_ready';
        console.log(`[${id}] QR ready`);
      } catch(e) { console.error('QR gen error:', e.message); }
    }
    if (connection === 'open') {
      sessions[id].status    = 'connected';
      sessions[id].qrDataUrl = null;
      sessions[id].qr        = null;
      sessions[id].phone     = sock.user?.id?.split(':')[0] || '';
      sessions[id].name      = sock.user?.name || '';
      console.log(`[${id}] Connected: ${sessions[id].phone}`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Disconnected code=${code}`);
      sessions[id].status = 'disconnected';
      if (code !== DisconnectReason?.loggedOut) {
        setTimeout(() => createSession(id), 5000);
      } else {
        fse.removeSync(authDir);
        delete sessions[id];
      }
    }
  });

  return sessions[id];
}

// ══════════════════════════════════════════════════════════════
// ROUTES
// ══════════════════════════════════════════════════════════════

app.get('/', (req, res) => res.json({
  status: 'ok',
  service: 'RahoFree WhatsApp Bridge',
  sessions: Object.keys(sessions).length
}));

// ── Start session — NON-BLOCKING, client polls for QR ─────────
app.post('/session/start', auth, async (req, res) => {
  const company_id = req.body?.company_id;
  if (company_id == null || company_id === '') {
    return res.status(400).json({ success: false, message: 'company_id required' });
  }
  const id = String(company_id);
  try {
    const session = await createSession(id);
    if (session.status === 'connected') {
      return res.json({ success: true, status: 'connected', phone: session.phone, name: session.name });
    }
    if (session.status === 'qr_ready' && session.qrDataUrl) {
      return res.json({ success: true, status: 'qr_ready', qr: session.qrDataUrl });
    }
    // Still connecting — tell client to poll
    return res.json({ success: true, status: 'connecting', message: 'Session shuru ho rahi hai, please poll /session/status' });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// ── Status ─────────────────────────────────────────────────────
app.get('/session/status', auth, (req, res) => {
  const company_id = req.query?.company_id;
  if (company_id == null || company_id === '') {
    return res.status(400).json({ success: false, message: 'company_id required' });
  }
  const id = String(company_id);
  const s  = sessions[id];
  if (!s) {
    const authDir = path.join(SESSIONS_DIR, `company_${id}`);
    if (fse.existsSync(path.join(authDir, 'creds.json'))) {
      createSession(id).catch(console.error);
      return res.json({ success: true, status: 'restoring' });
    }
    return res.json({ success: true, status: 'not_started' });
  }
  return res.json({ success: true, status: s.status, phone: s.phone || null, name: s.name || null, qr: s.qrDataUrl || null });
});

// ── Logout ─────────────────────────────────────────────────────
app.post('/session/logout', auth, async (req, res) => {
  const id = String(req.body?.company_id || '');
  const s  = sessions[id];
  if (s?.sock) { try { await s.sock.logout(); } catch(e) {} }
  if (s?.authDir) fse.removeSync(s.authDir);
  delete sessions[id];
  res.json({ success: true, message: 'Logged out' });
});

// ── Send text ──────────────────────────────────────────────────
app.post('/send/text', auth, async (req, res) => {
  const { company_id, phone, message } = req.body || {};
  const s = sessions[String(company_id || '')];
  if (!s || s.status !== 'connected') return res.status(400).json({ success: false, message: 'WhatsApp connected nahi hai' });
  try {
    await s.sock.sendMessage(formatJid(phone), { text: message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Send document/PDF ──────────────────────────────────────────
app.post('/send/document', auth, async (req, res) => {
  const { company_id, phone, base64, filename, caption, mimetype } = req.body || {};
  const s = sessions[String(company_id || '')];
  if (!s || s.status !== 'connected') return res.status(400).json({ success: false, message: 'WhatsApp connected nahi hai' });
  try {
    await s.sock.sendMessage(formatJid(phone), {
      document: Buffer.from(base64, 'base64'),
      fileName: filename || 'document.pdf',
      mimetype: mimetype || 'application/pdf',
      caption:  caption || ''
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Send image ─────────────────────────────────────────────────
app.post('/send/image', auth, async (req, res) => {
  const { company_id, phone, base64, caption } = req.body || {};
  const s = sessions[String(company_id || '')];
  if (!s || s.status !== 'connected') return res.status(400).json({ success: false, message: 'WhatsApp connected nahi hai' });
  try {
    await s.sock.sendMessage(formatJid(phone), { image: Buffer.from(base64, 'base64'), caption: caption || '' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Restore sessions on startup ────────────────────────────────
async function restoreAll() {
  if (!fse.existsSync(SESSIONS_DIR)) return;
  const dirs = fse.readdirSync(SESSIONS_DIR).filter(d => d.startsWith('company_'));
  for (const dir of dirs) {
    const id = dir.replace('company_', '');
    if (fse.existsSync(path.join(SESSIONS_DIR, dir, 'creds.json'))) {
      console.log(`Restoring session: ${id}`);
      createSession(id).catch(console.error);
    }
  }
}

app.listen(PORT, async () => {
  console.log(`RahoFree WhatsApp Bridge on port ${PORT}`);
  await restoreAll();
});
