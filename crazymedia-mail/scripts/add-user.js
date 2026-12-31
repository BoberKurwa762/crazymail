require('dotenv').config();
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');
const bcrypt = require('bcryptjs');
const { db } = require('../lib/db');
const { encrypt } = require('../lib/security');

(async () => {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const domain = String(process.env.MAIL_DOMAIN || 'crazymedia.com').toLowerCase();
  if (!email || !new RegExp(`^[^\\s@]+@${domain.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`, 'i').test(email)) {
    console.error(`Usage: npm run user:add -- name@${domain}`);
    process.exit(1);
  }
  const rl = readline.createInterface({ input, output });
  try {
    const appPassword = await rl.question('Create app sign-in password (12+ characters): ');
    const mailboxPassword = await rl.question('Mailbox IMAP/SMTP password or app-password: ');
    if (appPassword.length < 12) throw new Error('App password must be at least 12 characters.');
    if (!mailboxPassword) throw new Error('Mailbox password cannot be empty.');
    const passwordHash = await bcrypt.hash(appPassword, 12);
    db.prepare(`INSERT INTO users (email, password_hash, mailbox_password_enc) VALUES (?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash, mailbox_password_enc = excluded.mailbox_password_enc`)
      .run(email, passwordHash, encrypt(mailboxPassword));
    console.log(`\nCreated or updated ${email}.`);
    console.log('The account can now sign in. The mailbox itself must already exist with your mail provider.');
  } catch (error) {
    console.error(`\n${error.message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
    db.close();
  }
})();
