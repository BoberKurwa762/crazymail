# CRAZY MEDIA — Private Mail

A private, dark webmail interface for company addresses such as `name@crazymedia.com`.

This is a **real webmail application**, not a mock inbox. It connects to an existing mailbox provider over IMAP and SMTP. Received mail remains on the mail provider's server; sent copies are appended to the provider's Sent folder when the provider exposes one. App drafts and account/security settings are stored in the app's local SQLite database.

## Included

- Private sign-in with no public registration page.
- Company-domain restriction (`@crazymedia.com` by default).
- Bcrypt password hashing for the app sign-in password.
- AES-256-GCM encryption at rest for mailbox passwords and TOTP secrets.
- Authenticator-app TOTP two-factor authentication and ten one-time recovery codes.
- Inbox and server folders, message reading, unread state, archive/trash, attachments, IMAP search, and older-message paging.
- SMTP sending, with an attempt to save the outgoing MIME message into the provider's Sent folder.
- Persistent local drafts, app-password changes, session expiry, same-site session cookies, request-origin checks, security headers, and rate limits on sensitive actions.
- Owner-controlled account provisioning from the server terminal.

## What must exist before real mail works

The website does not create the `crazymedia.com` domain or mailboxes by itself. You need:

1. Control of the `crazymedia.com` domain and its DNS.
2. An email-hosting provider that hosts mailboxes for that domain and supports IMAP and SMTP username/password or app-password authentication.
3. Each mailbox (for example `hello@crazymedia.com`) created at that provider.
4. The provider's actual IMAP/SMTP hostname, port, and TLS settings.
5. The domain's MX, SPF, DKIM, and DMARC DNS records set exactly as instructed by the provider.

Do not guess DNS values. Copy the MX, SPF, DKIM, and DMARC records from the email provider's control panel. Incorrect DNS can prevent incoming mail or cause outgoing mail to be rejected or marked as spam.

This version uses IMAP/SMTP password or app-password authentication. Providers that disable password-based IMAP/SMTP and require OAuth2 need an OAuth2 adapter before they can be used. In particular, check the provider's current authentication rules before choosing it.

## Run locally

Requirements: Node.js 20 or newer and npm. ImapFlow's current installation guide requires Node.js 20+. The app was syntax-checked in a Node 22 environment.

```bash
# 1. Enter the project folder
cd crazymedia-mail

# 2. Install dependencies
npm install

# 3. Create local configuration
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env` for step 3. The included `npm run dev` command works in PowerShell as well.

Generate two independent secrets:

```bash
# Session signing secret
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"

# 32-byte encryption key (keep this safe; it protects stored mailbox passwords)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Put the first value in `SESSION_SECRET` and the second in `APP_ENCRYPTION_KEY` inside `.env`. Then set `IMAP_HOST`, `IMAP_PORT`, `IMAP_SECURE`, `SMTP_HOST`, `SMTP_PORT`, and `SMTP_SECURE` to the exact values supplied by the email host.

The sample `.env` starts in development mode for local testing. For a real deployment, change `NODE_ENV=production` and serve the app behind HTTPS. The production session cookie is marked `Secure`, so sign-in will not work over plain HTTP.

## Create a company mailbox account in the app

First create the actual mailbox at the email provider, for example `hello@crazymedia.com`. Then, from the project directory on the server, run:

```bash
npm run user:add -- hello@crazymedia.com
```

The command asks for:

- An app sign-in password (minimum 12 characters). This is what the person types into this website.
- The mailbox password or provider app-password. The app encrypts this value before storing it so the server can connect to IMAP/SMTP for that mailbox.

These can be different passwords. Do not share the `.env` encryption key or the `data/` directory. Only create accounts for mailboxes that already exist with the provider.

To reset an app sign-in password from the server terminal:

```bash
npm run user:reset-password -- hello@crazymedia.com
```

That command does not change the email-provider mailbox password.

## Start the website

```bash
npm start
```

Open `http://localhost:3000` for local testing. For internet access, deploy it to a server and put an HTTPS reverse proxy in front of port `3000` (for example, your hosting platform's managed HTTPS ingress). Do not expose the app publicly over plain HTTP.

### Docker

Build and run with a persistent data volume. Supply the same values from `.env` as environment variables to the container; never bake secrets into the image.

```bash
docker build -t crazy-media-private-mail .
docker run -d \
  --name crazy-media-mail \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  --env-file .env \
  -v crazy-mail-data:/app/data \
  crazy-media-private-mail
```

The sample command binds the app to localhost so an HTTPS reverse proxy can reach it without exposing port 3000 directly to the internet.

## First sign-in and 2FA

Sign in using the app password created by `user:add`. Open **Security & settings → Set up 2FA**, scan the QR code in a standard authenticator app, and verify the six-digit code. Save the ten recovery codes somewhere private; they are displayed only once. Each recovery code can be used once.

## Important privacy and deployment notes

- This app adds a private access layer; it is **not end-to-end encrypted email**. The mailbox provider still stores the emails, and the app server must decrypt a mailbox credential to access that mailbox.
- Use HTTPS only. Set a strong, unique `SESSION_SECRET` and `APP_ENCRYPTION_KEY`.
- Back up `data/crazy-mail.sqlite` and keep a separate, secure backup of `APP_ENCRYPTION_KEY`. Losing the key means encrypted mailbox passwords and TOTP secrets cannot be decrypted.
- Restrict server and backup access to trusted administrators. Anyone with both the SQLite database and encryption key can access stored mailbox credentials and TOTP secrets.
- Keep Node.js and dependencies updated. Use a provider with spam filtering and malware scanning; this app does not scan attachments itself.
- The application stores local drafts in SQLite. Incoming and sent mail are held by the configured mail provider, not copied into a separate app-owned mail archive.
- Do not use the example `.env` values as real credentials. Never commit `.env`, `data/`, or database backups to Git.

## Project structure

```text
crazymedia-mail/
├── lib/
│   ├── db.js              # SQLite data and session store
│   └── security.js        # AES-256-GCM encryption helpers
├── public/
│   ├── app.js             # Webmail interactions
│   ├── index.html         # Login and mail UI
│   ├── mark.svg           # App mark
│   └── styles.css         # Dark visual design
├── scripts/
│   ├── add-user.js        # Owner-controlled mailbox provisioning
│   └── reset-password.js  # App password reset
├── server.js              # Express, IMAP, SMTP, auth and 2FA routes
├── .env.example
├── Dockerfile
└── package.json
```
