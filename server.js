/**
 * RahoFree ERP — WhatsApp Web Bridge
 * Uses @whiskeysockets/baileys (free, open-source)
 * Multi-session: each company_id gets own WhatsApp connection
 * 
 * Deploy on: Railway / Render / VPS (Node.js required)
 */

const express    = require('express');
const cors       = require('cors');
const QRCode     = require('qrcode');
const fse        = require('fs-extra');
const path       = require('path');
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino       = require('pino');

const app  = express();
const PORT = process.env.PORT || 3001;
const API_KEY = process.env.API_KEY || 'rahofree_wa_secret_2026'; // Change this!

app.use(express.json({ limit: '50mb' }));
app.use(cors());

// ── Sessions store ──────────────────────────────────────────
// sessions[companyId] = { sock, status, qr, authDir }
const sessions = {};
const SESSIONS_DIR = path.join(__dirname, 'sessions');
fse.ensureDirSync(SESSIONS_DIR);

// ── Auth middleware ──────────────────────────────────────────
function auth(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.key;
  if (key !== API_KEY) return res.status(401).json({ success: false, message: 'Unauthorized' });
  next();
}

// ── Create/restore WhatsApp session ─────────────────────────
async function createSession(companyId) {
  if (sessions[companyId]?.status === 'connected') return sessions[companyId];

  const authDir = path.join(SESSIONS_DIR, `company_${companyId}`);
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
    keepAliveIntervalMs: 10000,
  });

  sessions[companyId] = { sock, status: 'connecting', qr: null, authDir, qrDataUrl: null };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      sessions[companyId].qr = qr;
      sessions[companyId].qrDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
      sessions[companyId].status = 'qr_ready';
      console.log(`[${companyId}] QR ready`);
    }
    if (connection === 'open') {
      sessions[companyId].status = 'connected';
      sessions[companyId].qr = null;
      sessions[companyId].qrDataUrl = null;
      const user = sock.user;
      sessions[companyId].phone = user?.id?.split(':')[0] || '';
      sessions[companyId].name  = user?.name || '';
      console.log(`[${companyId}] Connected: ${sessions[companyId].phone}`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      sessions[companyId].status = 'disconnected';
      console.log(`[${companyId}] Disconnected (code ${code}), reconnect: ${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(() => createSession(companyId), 3000);
      } else {
        // Logged out - clear auth
        fse.removeSync(sessions[companyId].authDir);
        delete sessions[companyId];
      }
    }
  });

  return sessions[companyId];
}

// ── FORMAT number ─────────────────────────────────────────────
function formatJid(phone) {
  // Remove non-digits, ensure country code
  let num = phone.replace(/\D/g, '');
  if (num.startsWith('0')) num = '91' + num.slice(1); // India default
  if (!num.startsWith('91') && num.length === 10) num = '91' + num;
  return num + '@s.whatsapp.net';
}

// ══════════════════════════════════════════════════════════════
// ROUTES
// ══════════════════════════════════════════════════════════════

// Health check
app.get('/', (req, res) => res.json({ status: 'ok', service: 'RahoFree WhatsApp Bridge', sessions: Object.keys(sessions).length }));

// ── GET QR code for a company ─────────────────────────────────
app.post('/session/start', auth, async (req, res) => {
  const { company_id } = req.body;
  if (company_id == null || company_id === '') return res.status(400).json({ success: false, message: 'company_id required' });

  try {
    const session = await createSession(String(company_id));
    if (session.status === 'connected') {
      return res.json({ success: true, status: 'connected', phone: session.phone, name: session.name });
    }
    // Wait up to 15s for QR
    let waited = 0;
    while (!sessions[company_id]?.qrDataUrl && waited < 15000) {
      await new Promise(r => setTimeout(r, 500));
      waited += 500;
    }
    const s = sessions[company_id];
    if (s?.qrDataUrl) {
      return res.json({ success: true, status: 'qr_ready', qr: s.qrDataUrl });
    }
    return res.json({ success: false, message: 'QR generation timeout' });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// ── Get session status ────────────────────────────────────────
app.get('/session/status', auth, async (req, res) => {
  const { company_id } = req.query;
  if (company_id == null || company_id === '') return res.status(400).json({ success: false, message: 'company_id required' });
  const s = sessions[String(company_id)];
  if (!s) {
    // Check if auth files exist (previously connected)
    const authDir = path.join(SESSIONS_DIR, `company_${company_id}`);
    const hasAuth = fse.existsSync(path.join(authDir, 'creds.json'));
    if (hasAuth) {
      createSession(company_id); // restore in background
      return res.json({ success: true, status: 'restoring' });
    }
    return res.json({ success: true, status: 'not_started' });
  }
  res.json({ success: true, status: s.status, phone: s.phone || null, name: s.name || null, qr: s.qrDataUrl || null });
});

// ── Logout / disconnect ───────────────────────────────────────
app.post('/session/logout', auth, async (req, res) => {
  const { company_id } = req.body;
  const s = sessions[company_id];
  if (s?.sock) {
    try { await s.sock.logout(); } catch(e) {}
    fse.removeSync(s.authDir);
    delete sessions[company_id];
  }
  res.json({ success: true, message: 'Logged out' });
});

// ── SEND TEXT message ─────────────────────────────────────────
app.post('/send/text', auth, async (req, res) => {
  const { company_id, phone, message } = req.body;
  if (!company_id || !phone || !message)
    return res.status(400).json({ success: false, message: 'company_id, phone, message required' });

  const s = sessions[company_id];
  if (!s || s.status !== 'connected')
    return res.status(400).json({ success: false, message: 'WhatsApp not connected for this company' });

  try {
    const jid = formatJid(phone);
    await s.sock.sendMessage(jid, { text: message });
    res.json({ success: true, message: 'Message sent' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── SEND PDF / Document ───────────────────────────────────────
app.post('/send/document', auth, async (req, res) => {
  const { company_id, phone, base64, filename, caption, mimetype } = req.body;
  if (!company_id || !phone || !base64)
    return res.status(400).json({ success: false, message: 'company_id, phone, base64 required' });

  const s = sessions[company_id];
  if (!s || s.status !== 'connected')
    return res.status(400).json({ success: false, message: 'WhatsApp not connected' });

  try {
    const jid = formatJid(phone);
    const buffer = Buffer.from(base64, 'base64');
    await s.sock.sendMessage(jid, {
      document: buffer,
      fileName: filename || 'document.pdf',
      mimetype: mimetype || 'application/pdf',
      caption: caption || ''
    });
    res.json({ success: true, message: 'Document sent' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── SEND IMAGE ────────────────────────────────────────────────
app.post('/send/image', auth, async (req, res) => {
  const { company_id, phone, base64, caption } = req.body;
  const s = sessions[company_id];
  if (!s || s.status !== 'connected')
    return res.status(400).json({ success: false, message: 'WhatsApp not connected' });

  try {
    const jid = formatJid(phone);
    const buffer = Buffer.from(base64, 'base64');
    await s.sock.sendMessage(jid, { image: buffer, caption: caption || '' });
    res.json({ success: true, message: 'Image sent' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── Auto-restore sessions on startup ─────────────────────────
async function restoreAllSessions() {
  if (!fse.existsSync(SESSIONS_DIR)) return;
  const dirs = fse.readdirSync(SESSIONS_DIR).filter(d => d.startsWith('company_'));
  for (const dir of dirs) {
    const companyId = dir.replace('company_', '');
    const credFile = path.join(SESSIONS_DIR, dir, 'creds.json');
    if (fse.existsSync(credFile)) {
      console.log(`Restoring session for company ${companyId}...`);
      createSession(companyId).catch(console.error);
    }
  }
}

app.listen(PORT, async () => {
  console.log(`RahoFree WhatsApp Bridge running on port ${PORT}`);
  await restoreAllSessions();
});
