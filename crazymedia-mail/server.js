require('dotenv').config();
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const helmet = require('helmet');
const multer = require('multer');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { htmlToText } = require('html-to-text');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const { db, SQLiteSessionStore } = require('./lib/db');
const { encrypt, decrypt } = require('./lib/security');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DOMAIN = String(process.env.MAIL_DOMAIN || 'crazymedia.com').toLowerCase();
const isProduction = process.env.NODE_ENV === 'production';

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET is missing or too short. Add a random value of at least 32 characters to .env.');
}
// Validate the encryption key before accepting requests.
encrypt('startup-check');
for (const name of ['IMAP_HOST', 'SMTP_HOST']) {
  if (!process.env[name]) throw new Error(`${name} is missing from .env.`);
}

app.disable('x-powered-by');
app.set('trust proxy', isProduction ? 1 : false);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Request origin was rejected.' });
      } catch { return res.status(403).json({ error: 'Request origin was rejected.' }); }
    }
    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return res.status(403).json({ error: 'Cross-site request was rejected.' });
  }
  next();
});
app.use(session({
  name: 'crazy.sid',
  secret: process.env.SESSION_SECRET,
  store: new SQLiteSessionStore(db),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    maxAge: 8 * 60 * 60 * 1000
  }
}));
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: isProduction ? '1h' : 0 }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false });
const actionLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 35, standardHeaders: 'draft-8', legacyHeaders: false });
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 8, fields: 20 }
});

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}
function validEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.toLowerCase().endsWith(`@${DOMAIN}`);
}
function cleanFolder(value) {
  if (typeof value !== 'string' || value.length > 200 || /[\r\n\0]/.test(value)) return 'INBOX';
  return value || 'INBOX';
}
function formatAddresses(items) {
  return (items || []).map(item => item.name ? `${item.name} <${item.address}>` : item.address).filter(Boolean).join(', ');
}
function sessionPromise(req, method) {
  return new Promise((resolve, reject) => req.session[method](error => error ? reject(error) : resolve()));
}
function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Please sign in again.' });
  next();
}
function userById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}
function secondFactorValid(user, token) {
  if (!user || !user.totp_secret_enc || !token) return false;
  const secret = decrypt(user.totp_secret_enc);
  return /^\d{6}$/.test(String(token).trim()) && speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token: String(token).trim(),
    window: 1
  });
}
async function consumeRecoveryCode(user, token) {
  const hashes = JSON.parse(user.recovery_hashes || '[]');
  for (let index = 0; index < hashes.length; index += 1) {
    if (await bcrypt.compare(String(token).trim().toUpperCase(), hashes[index])) {
      hashes.splice(index, 1);
      db.prepare('UPDATE users SET recovery_hashes = ? WHERE id = ?').run(JSON.stringify(hashes), user.id);
      return true;
    }
  }
  return false;
}
async function verifySecondFactor(user, token) {
  if (secondFactorValid(user, token)) return true;
  return consumeRecoveryCode(user, token);
}
async function establishSession(req, userId) {
  await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
  req.session.userId = userId;
  await sessionPromise(req, 'save');
}
function createImapClient(user) {
  return new ImapFlow({
    host: process.env.IMAP_HOST,
    port: Number(process.env.IMAP_PORT || 993),
    secure: String(process.env.IMAP_SECURE || 'true').toLowerCase() === 'true',
    auth: { user: user.email, pass: decrypt(user.mailbox_password_enc) },
    logger: false,
    socketTimeout: 25000,
    greetingTimeout: 15000
  });
}
async function withImap(user, work) {
  const client = createImapClient(user);
  client.on('error', () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.logout().catch(() => {});
  }
}
function getFolders(client) {
  return client.list().then(folders => folders.map(folder => ({
    path: folder.path,
    name: folder.name,
    specialUse: folder.specialUse || null,
    delimiter: folder.delimiter || '/'
  })));
}
async function selectKnownFolder(client, requested) {
  const folders = await getFolders(client);
  const folder = folders.find(item => item.path === requested) || (requested.toUpperCase() === 'INBOX' ? { path: 'INBOX' } : null);
  if (!folder) {
    const error = new Error('That mail folder does not exist.');
    error.status = 404;
    throw error;
  }
  return folder.path;
}

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'CRAZY MEDIA PRIVATE MAIL' }));

app.post('/api/login', authLimiter, asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const code = String(req.body.code || '').trim();
  if (!validEmail(email) || password.length < 1 || password.length > 200) return res.status(400).json({ error: 'Enter a valid CRAZY MEDIA email and password.' });
  const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  if (user.totp_enabled) {
    if (!code) {
      req.session.pendingUserId = user.id;
      req.session.pendingUntil = Date.now() + 5 * 60 * 1000;
      return res.json({ needs2fa: true });
    }
    if (!(await verifySecondFactor(user, code))) return res.status(401).json({ error: 'The verification code is incorrect or expired.' });
  }
  await establishSession(req, user.id);
  res.json({ ok: true, email: user.email, twoFactorEnabled: Boolean(user.totp_enabled) });
}));

app.post('/api/login/verify', authLimiter, asyncRoute(async (req, res) => {
  const pendingId = req.session.pendingUserId;
  if (!pendingId || !req.session.pendingUntil || req.session.pendingUntil < Date.now()) {
    req.session.pendingUserId = null;
    req.session.pendingUntil = null;
    return res.status(401).json({ error: 'Your sign-in check expired. Start again.' });
  }
  const user = userById(pendingId);
  if (!user || !user.totp_enabled || !(await verifySecondFactor(user, req.body.code))) {
    return res.status(401).json({ error: 'The verification code is incorrect.' });
  }
  await establishSession(req, user.id);
  res.json({ ok: true, email: user.email, twoFactorEnabled: true });
}));

app.post('/api/logout', requireAuth, asyncRoute(async (req, res) => {
  await new Promise((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
  res.clearCookie('crazy.sid', { httpOnly: true, sameSite: 'strict', secure: isProduction });
  res.json({ ok: true });
}));

app.get('/api/me', requireAuth, (req, res) => {
  const user = userById(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
  res.json({ email: user.email, twoFactorEnabled: Boolean(user.totp_enabled), createdAt: user.created_at });
});

app.get('/api/folders', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folders = await withImap(user, getFolders);
  res.json({ folders });
}));

app.get('/api/messages', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folder = cleanFolder(req.query.folder);
  const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1));
  const pageSize = 50;
  const messages = await withImap(user, async client => {
    const path = await selectKnownFolder(client, folder);
    const lock = await client.getMailboxLock(path);
    try {
      const searchTerm = String(req.query.q || '').trim().slice(0, 120);
      const count = client.mailbox.exists || 0;
      if (!count) return { messages: [], total: 0 };
      let rows;
      let total = count;
      if (searchTerm) {
        const matchingUids = await client.search({ or: [
          { from: searchTerm }, { to: searchTerm }, { subject: searchTerm }, { body: searchTerm }
        ] }, { uid: true });
        matchingUids.sort((a, b) => a - b);
        total = matchingUids.length;
        const endIndex = Math.max(0, total - ((page - 1) * pageSize));
        const startIndex = Math.max(0, endIndex - pageSize);
        const pageUids = matchingUids.slice(startIndex, endIndex);
        rows = pageUids.length ? await client.fetchAll(pageUids, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true }) : [];
      } else {
        const end = count - ((page - 1) * pageSize);
        if (end < 1) return { messages: [], total: count };
        const start = Math.max(1, end - pageSize + 1);
        rows = await client.fetchAll(`${start}:${end}`, { uid: true, envelope: true, flags: true, internalDate: true });
      }
      return {
        total,
        messages: rows.sort((a, b) => b.uid - a.uid).map(message => ({
          uid: String(message.uid),
          from: formatAddresses(message.envelope && message.envelope.from),
          to: formatAddresses(message.envelope && message.envelope.to),
          subject: (message.envelope && message.envelope.subject) || '(no subject)',
          date: (message.internalDate || (message.envelope && message.envelope.date) || new Date()).toISOString(),
          unread: !(message.flags && message.flags.has('\\Seen')),
          flagged: Boolean(message.flags && message.flags.has('\\Flagged'))
        }))
      };
    } finally { lock.release(); }
  });
  res.json({ folder, ...messages, page, pageSize });
}));

app.get('/api/messages/:uid', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folder = cleanFolder(req.query.folder);
  const uid = String(req.params.uid);
  if (!/^\d{1,20}$/.test(uid)) return res.status(400).json({ error: 'Invalid message reference.' });
  const result = await withImap(user, async client => {
    const path = await selectKnownFolder(client, folder);
    const lock = await client.getMailboxLock(path);
    try {
      const message = await client.fetchOne(uid, { uid: true, envelope: true, source: true, flags: true, internalDate: true }, { uid: true });
      if (!message) return null;
      if (!(message.flags && message.flags.has('\\Seen'))) await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      const parsed = await simpleParser(message.source);
      const text = parsed.text || (parsed.html ? htmlToText(parsed.html, { wordwrap: 90 }) : '');
      return {
        uid,
        from: formatAddresses(parsed.from && parsed.from.value) || formatAddresses(message.envelope && message.envelope.from),
        to: formatAddresses(parsed.to && parsed.to.value) || formatAddresses(message.envelope && message.envelope.to),
        cc: formatAddresses(parsed.cc && parsed.cc.value),
        subject: parsed.subject || (message.envelope && message.envelope.subject) || '(no subject)',
        date: (parsed.date || message.internalDate || new Date()).toISOString(),
        text: String(text || '').slice(0, 120000),
        attachments: (parsed.attachments || []).map((attachment, index) => ({
          index,
          filename: attachment.filename || `attachment-${index + 1}`,
          contentType: attachment.contentType || 'application/octet-stream',
          size: attachment.size || 0
        }))
      };
    } finally { lock.release(); }
  });
  if (!result) return res.status(404).json({ error: 'Message not found.' });
  res.json({ message: result });
}));

app.get('/api/messages/:uid/attachments/:index', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folder = cleanFolder(req.query.folder);
  const uid = String(req.params.uid);
  const index = Number.parseInt(req.params.index, 10);
  if (!/^\d{1,20}$/.test(uid) || !Number.isInteger(index) || index < 0 || index > 30) return res.status(400).json({ error: 'Invalid attachment reference.' });
  const attachment = await withImap(user, async client => {
    const path = await selectKnownFolder(client, folder);
    const lock = await client.getMailboxLock(path);
    try {
      const message = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!message) return null;
      const parsed = await simpleParser(message.source);
      return (parsed.attachments || [])[index] || null;
    } finally { lock.release(); }
  });
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  const filename = String(attachment.filename || `attachment-${index + 1}`).replace(/[\r\n"\\]/g, '_');
  res.setHeader('Content-Type', attachment.contentType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(attachment.content);
}));

app.post('/api/messages/:uid/read', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folder = cleanFolder(req.body.folder);
  const uid = String(req.params.uid);
  if (!/^\d{1,20}$/.test(uid)) return res.status(400).json({ error: 'Invalid message reference.' });
  await withImap(user, async client => {
    const path = await selectKnownFolder(client, folder);
    const lock = await client.getMailboxLock(path);
    try {
      if (req.body.read === false) await client.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
      else await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
    } finally { lock.release(); }
  });
  res.json({ ok: true });
}));

app.post('/api/messages/:uid/move', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const source = cleanFolder(req.body.folder);
  const destination = cleanFolder(req.body.destination);
  const uid = String(req.params.uid);
  if (!/^\d{1,20}$/.test(uid)) return res.status(400).json({ error: 'Invalid message reference.' });
  await withImap(user, async client => {
    const sourcePath = await selectKnownFolder(client, source);
    const targetPath = await selectKnownFolder(client, destination);
    const lock = await client.getMailboxLock(sourcePath);
    try { await client.messageMove(uid, targetPath, { uid: true }); }
    finally { lock.release(); }
  });
  res.json({ ok: true });
}));

app.delete('/api/messages/:uid', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const folder = cleanFolder(req.query.folder);
  const uid = String(req.params.uid);
  if (!/^\d{1,20}$/.test(uid)) return res.status(400).json({ error: 'Invalid message reference.' });
  await withImap(user, async client => {
    const path = await selectKnownFolder(client, folder);
    const lock = await client.getMailboxLock(path);
    try { await client.messageDelete(uid, { uid: true }); }
    finally { lock.release(); }
  });
  res.json({ ok: true });
}));

app.post('/api/send', requireAuth, actionLimiter, upload.array('attachments', 8), asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const to = String(req.body.to || '').trim();
  const cc = String(req.body.cc || '').trim();
  const subject = String(req.body.subject || '').slice(0, 998);
  const text = String(req.body.text || '').slice(0, 100000);
  if (!to || to.length > 3000 || !text && !subject) return res.status(400).json({ error: 'Add at least a recipient and some message content.' });
  const attachments = (req.files || []).map(file => ({ filename: file.originalname.replace(/[\r\n]/g, '_'), content: file.buffer, contentType: file.mimetype }));
  const options = { from: user.email, to, ...(cc ? { cc } : {}), subject, text, attachments };
  const generator = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  let smtp;
  try {
    const built = await generator.sendMail(options);
    smtp = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 465),
      secure: String(process.env.SMTP_SECURE || 'true').toLowerCase() === 'true',
      auth: { user: user.email, pass: decrypt(user.mailbox_password_enc) },
      tls: { minVersion: 'TLSv1.2' },
      connectionTimeout: 20000,
      greetingTimeout: 15000,
      socketTimeout: 30000
    });
    await smtp.sendMail({ envelope: built.envelope, raw: built.message });
    let sentCopySaved = false;
    try {
      await withImap(user, async client => {
        const folders = await getFolders(client);
        const sentFolder = folders.find(item => item.specialUse === '\\Sent') || folders.find(item => /(^|[/. ])sent( items| messages)?$/i.test(item.name) || /(^|[/. ])sent( items| messages)?$/i.test(item.path));
        if (sentFolder) {
          await client.append(sentFolder.path, built.message, ['\\Seen']);
          sentCopySaved = true;
        }
      });
    } catch (error) {
      console.warn('Message delivered, but the Sent copy could not be saved:', error.message);
    }
    res.json({ ok: true, sentCopySaved });
  } finally {
    generator.close();
    if (smtp) smtp.close();
  }
}));

app.get('/api/drafts', requireAuth, (req, res) => {
  const drafts = db.prepare('SELECT id, recipient, cc, subject, body, updated_at AS updatedAt FROM drafts WHERE user_id = ? ORDER BY updated_at DESC')
    .all(req.session.userId);
  res.json({ drafts });
});
app.post('/api/drafts', requireAuth, (req, res) => {
  const id = String(req.body.id || crypto.randomUUID());
  const recipient = String(req.body.recipient || '').slice(0, 3000);
  const cc = String(req.body.cc || '').slice(0, 3000);
  const subject = String(req.body.subject || '').slice(0, 998);
  const body = String(req.body.body || '').slice(0, 100000);
  db.prepare(`INSERT INTO drafts (id, user_id, recipient, cc, subject, body, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET recipient=excluded.recipient, cc=excluded.cc, subject=excluded.subject, body=excluded.body, updated_at=CURRENT_TIMESTAMP
    WHERE drafts.user_id=excluded.user_id`).run(id, req.session.userId, recipient, cc, subject, body);
  res.json({ ok: true, id });
});
app.delete('/api/drafts/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM drafts WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  res.json({ ok: true });
});

app.post('/api/2fa/setup', requireAuth, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  if (user.totp_enabled) return res.status(409).json({ error: 'Two-factor authentication is already enabled.' });
  const secret = speakeasy.generateSecret({ length: 20, name: `CRAZY MEDIA (${user.email})`, issuer: 'CRAZY MEDIA' });
  req.session.setupTotpEnc = encrypt(secret.base32);
  await sessionPromise(req, 'save').catch(() => {});
  const qr = await QRCode.toDataURL(secret.otpauth_url, { width: 220, margin: 1, color: { dark: '#f5f5f5', light: '#0c0c0e' } });
  res.json({ qr, secret: secret.base32, issuer: 'CRAZY MEDIA' });
}));
app.post('/api/2fa/enable', requireAuth, actionLimiter, asyncRoute(async (req, res) => {
  const encrypted = req.session.setupTotpEnc;
  if (!encrypted) return res.status(400).json({ error: 'Start the setup process first.' });
  const secret = decrypt(encrypted);
  const token = String(req.body.code || '').trim();
  if (!/^\d{6}$/.test(token) || !speakeasy.totp.verify({ secret, encoding: 'base32', token, window: 1 })) {
    return res.status(400).json({ error: 'That code did not verify. Check the authenticator and try again.' });
  }
  const recoveryCodes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex').toUpperCase());
  const recoveryHashes = await Promise.all(recoveryCodes.map(code => bcrypt.hash(code, 10)));
  db.prepare('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, recovery_hashes = ? WHERE id = ?')
    .run(encrypt(secret), JSON.stringify(recoveryHashes), req.session.userId);
  delete req.session.setupTotpEnc;
  await sessionPromise(req, 'save');
  res.json({ ok: true, recoveryCodes });
}));
app.post('/api/2fa/disable', requireAuth, actionLimiter, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  if (!user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is not enabled.' });
  if (!(await verifySecondFactor(user, req.body.code))) return res.status(401).json({ error: 'Verification failed.' });
  db.prepare('UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, recovery_hashes = \'[]\' WHERE id = ?').run(user.id);
  res.json({ ok: true });
}));

app.post('/api/account/password', requireAuth, actionLimiter, asyncRoute(async (req, res) => {
  const user = userById(req.session.userId);
  const current = String(req.body.currentPassword || '');
  const next = String(req.body.newPassword || '');
  if (!(await bcrypt.compare(current, user.password_hash))) return res.status(401).json({ error: 'Current password is incorrect.' });
  if (next.length < 12 || next.length > 200) return res.status(400).json({ error: 'New password must be between 12 and 200 characters.' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(next, 12), user.id);
  res.json({ ok: true });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found.' }));
app.get(/.*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error.status || (error instanceof multer.MulterError ? 400 : 500));
  if (status >= 500) console.error(error);
  const message = status >= 500
    ? 'The mail service could not complete that request. Check the server mail settings and try again.'
    : error.message;
  res.status(status).json({ error: message || 'Request failed.' });
});

const server = app.listen(PORT, () => {
  console.log(`CRAZY MEDIA Private Mail running on port ${PORT}`);
  console.log(`Allowed mailbox domain: ${DOMAIN}`);
});
function shutdown() {
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
