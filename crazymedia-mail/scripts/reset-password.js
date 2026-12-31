require('dotenv').config();
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');
const bcrypt = require('bcryptjs');
const { db } = require('../lib/db');

(async () => {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  if (!email) {
    console.error('Usage: npm run user:reset-password -- name@crazymedia.com');
    process.exit(1);
  }
  const rl = readline.createInterface({ input, output });
  try {
    const password = await rl.question('New app sign-in password (12+ characters): ');
    if (password.length < 12) throw new Error('Password must be at least 12 characters.');
    const result = await db.prepare('UPDATE users SET password_hash = ? WHERE email = ?')
      .run(await bcrypt.hash(password, 12), email);
    if (!result.changes) throw new Error('No matching account was found.');
    console.log(`Updated the app sign-in password for ${email}.`);
    console.log('This does not change the mailbox provider password.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    rl.close();
    db.close();
  }
})();
