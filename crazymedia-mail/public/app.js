const state = {
  user: null,
  folder: 'INBOX',
  folders: [],
  folderMap: { INBOX: 'INBOX', SENT: 'Sent' },
  messages: [],
  drafts: [],
  selectedUid: null,
  selectedMessage: null,
  search: '',
  page: 1,
  totalMessages: 0,
  composeDraftId: null,
  loginNeeds2fa: false,
  loginPassword: ''
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const loginView = $('#loginView');
const appView = $('#appView');
const workspace = $('.mail-workspace');
const loginForm = $('#loginForm');
const loginError = $('#loginError');
const toastElement = $('#toast');
let toastTimer;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && !(body instanceof FormData) && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(`/api${path}`, {
    method: options.method || 'GET',
    headers,
    body,
    credentials: 'same-origin',
    cache: 'no-store'
  });
  let data = {};
  try { data = await response.json(); } catch { /* empty response */ }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function toast(message, duration = 3000) {
  toastElement.textContent = message;
  toastElement.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastElement.classList.remove('visible'), duration);
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.textContent = label || 'Please wait…';
  } else {
    button.disabled = false;
    if (button.dataset.originalHtml) button.innerHTML = button.dataset.originalHtml;
    delete button.dataset.originalHtml;
  }
}

function niceDate(value, full = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (!full && date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (!full && date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return date.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) + (full ? ` · ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '');
}

function showLogin() {
  appView.classList.add('hidden');
  loginView.classList.remove('hidden');
}

async function showApp(user) {
  state.user = user;
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');
  $('#accountEmail').textContent = user.email;
  $('#settingsEmail').textContent = user.email;
  await loadFolders();
  await loadCurrentFolder();
}

function folderLabel(folder) {
  if (folder.specialUse === '\\Sent' || /(^|[/. ])sent( items| messages)?$/i.test(folder.name) || /(^|[/. ])sent( items| messages)?$/i.test(folder.path)) return 'Sent';
  if (folder.specialUse === '\\Trash' || /trash|deleted items/i.test(folder.name)) return 'Trash';
  if (folder.specialUse === '\\Junk' || /spam|junk/i.test(folder.name)) return 'Spam';
  if (folder.specialUse === '\\Archive' || /archive/i.test(folder.name)) return 'Archive';
  if (folder.specialUse === '\\Drafts' || /drafts/i.test(folder.name)) return 'Provider drafts';
  return folder.name || folder.path;
}

async function loadFolders() {
  try {
    const result = await api('/folders');
    state.folders = result.folders || [];
    const inbox = state.folders.find(folder => folder.specialUse === '\\Inbox' || folder.path.toUpperCase() === 'INBOX');
    const sent = state.folders.find(folder => folder.specialUse === '\\Sent') || state.folders.find(folder => folderLabel(folder) === 'Sent');
    state.folderMap.INBOX = inbox ? inbox.path : 'INBOX';
    if (sent) state.folderMap.SENT = sent.path;
    renderFolderNav();
  } catch (error) {
    toast(error.message, 5000);
  }
}

function renderFolderNav() {
  const nav = $('#extraFolders');
  const ignored = new Set([state.folderMap.INBOX, state.folderMap.SENT]);
  const seen = new Set();
  const extras = state.folders.filter(folder => {
    const label = folderLabel(folder);
    if (ignored.has(folder.path) || label === 'Provider drafts' || seen.has(folder.path)) return false;
    seen.add(folder.path);
    return true;
  });
  nav.innerHTML = extras.map(folder => {
    const label = folderLabel(folder);
    const active = state.folder === folder.path;
    const icon = label === 'Trash' ? '⌫' : label === 'Spam' ? '⊘' : label === 'Archive' ? '▣' : '▤';
    return `<button class="folder-link ${active ? 'active' : ''}" data-folder="${escapeHtml(folder.path)}"><span class="folder-icon">${icon}</span><span>${escapeHtml(label)}</span></button>`;
  }).join('');
  $$('.folder-link[data-folder="INBOX"], .folder-link[data-folder="SENT"], .folder-link[data-folder="DRAFTS"]').forEach(button => {
    button.classList.toggle('active', state.folder === (button.dataset.folder === 'SENT' ? state.folderMap.SENT : button.dataset.folder));
  });
}

function activeFolderTitle() {
  if (state.folder === 'DRAFTS') return 'Drafts';
  if (state.folder === state.folderMap.INBOX) return 'Inbox';
  if (state.folder === state.folderMap.SENT) return 'Sent';
  const folder = state.folders.find(item => item.path === state.folder);
  return folder ? folderLabel(folder) : state.folder;
}

async function loadCurrentFolder() {
  state.selectedUid = null;
  state.selectedMessage = null;
  $('#currentFolderTitle').textContent = activeFolderTitle();
  $('#listHeading').textContent = state.folder === 'DRAFTS' ? 'Saved drafts' : 'All messages';
  $('#listSubheading').textContent = state.folder === 'DRAFTS' ? 'Stored in this private workspace' : 'Your private correspondence';
  $('#messagePanel').innerHTML = emptyMessageMarkup();
  if (window.innerWidth <= 520) workspace.classList.remove('show-message');
  if (state.folder === 'DRAFTS') {
    await loadDrafts();
  } else {
    await loadMessages();
  }
  renderFolderNav();
}

function emptyMessageMarkup() {
  return `<div class="empty-message-state"><div class="empty-mark">C<span>.</span></div><div class="empty-kicker">PRIVATE CHANNEL / READY</div><h3>Select a message.</h3><p>Your correspondence stays on your mail server. Select a message to open it here.</p><div class="empty-rule"><span></span><i>NO PREVIEW SELECTED</i><span></span></div></div>`;
}

async function loadMessages(page = 1) {
  state.page = page;
  const list = $('#messageList');
  list.innerHTML = '<div class="loading-state"><span class="loading-ring"></span> SYNCING MAILBOX…</div>';
  $('#syncStatus').textContent = 'SYNCING';
  try {
    const folder = state.folder;
    const data = await api(`/messages?folder=${encodeURIComponent(folder)}&page=${page}&q=${encodeURIComponent(state.search)}`);
    state.totalMessages = data.total || 0;
    state.messages = page === 1 ? (data.messages || []) : state.messages.concat(data.messages || []);
    $('#messageCount').textContent = `${data.total} MESSAGE${data.total === 1 ? '' : 'S'}`;
    $('#paginationControl').classList.toggle('hidden', state.messages.length >= state.totalMessages || state.totalMessages === 0);
    $('#syncStatus').textContent = 'SYNC COMPLETE';
    if (folder === state.folderMap.INBOX) {
      const unread = state.messages.filter(message => message.unread).length;
      $('#inboxCount').textContent = unread ? String(unread) : '';
    }
    renderMessageList();
  } catch (error) {
    list.innerHTML = `<div class="empty-list">${escapeHtml(error.message)}<br><br><span>CHECK MAIL HOST CONNECTION</span></div>`;
    $('#messageCount').textContent = 'UNAVAILABLE';
    $('#syncStatus').textContent = 'SYNC FAILED';
    $('#paginationControl').classList.add('hidden');
  }
}

async function loadDrafts() {
  const list = $('#messageList');
  list.innerHTML = '<div class="loading-state"><span class="loading-ring"></span> LOADING DRAFTS…</div>';
  try {
    const data = await api('/drafts');
    state.drafts = data.drafts || [];
    $('#draftCount').textContent = state.drafts.length ? String(state.drafts.length) : '';
    $('#messageCount').textContent = `${state.drafts.length} DRAFT${state.drafts.length === 1 ? '' : 'S'}`;
    $('#syncStatus').textContent = 'LOCAL VAULT';
    $('#paginationControl').classList.add('hidden');
    renderDraftList();
  } catch (error) {
    list.innerHTML = `<div class="empty-list">${escapeHtml(error.message)}</div>`;
  }
}

function filtered(items, text) {
  const term = text.trim().toLowerCase();
  if (!term) return items;
  return items.filter(item => `${item.from || ''} ${item.subject || ''} ${item.to || ''} ${item.recipient || ''} ${item.body || ''}`.toLowerCase().includes(term));
}

function renderMessageList() {
  const list = $('#messageList');
  const messages = filtered(state.messages, state.search);
  if (!messages.length) {
    list.innerHTML = `<div class="empty-list">${state.search ? 'NO MATCHING MESSAGES' : 'NO MESSAGES IN THIS FOLDER'}<br><br><span>PRIVATE CHANNEL / CLEAR</span></div>`;
    return;
  }
  list.innerHTML = messages.map(message => {
    const selected = state.selectedUid === message.uid;
    const sender = state.folder === state.folderMap.SENT ? `To: ${message.to || 'Unknown recipient'}` : (message.from || 'Unknown sender');
    const subject = message.subject || '(no subject)';
    return `<button class="message-row ${message.unread ? 'unread' : ''} ${selected ? 'selected' : ''}" data-uid="${escapeHtml(message.uid)}">
      ${message.unread ? '<span class="message-unread-dot"></span>' : ''}
      <div class="message-row-top"><span class="message-sender">${escapeHtml(sender)}</span><span class="message-date">${escapeHtml(niceDate(message.date))}</span></div>
      <div class="message-subject">${escapeHtml(subject)}</div>
      <div class="message-preview">${escapeHtml(message.flagged ? '◆ Flagged message' : 'Open message to read contents')}</div>
    </button>`;
  }).join('');
}

function renderDraftList() {
  const list = $('#messageList');
  const drafts = filtered(state.drafts, state.search);
  if (!drafts.length) {
    list.innerHTML = `<div class="empty-list">${state.search ? 'NO MATCHING DRAFTS' : 'NO SAVED DRAFTS'}<br><br><span>YOUR UNSENT NOTES STAY HERE</span></div>`;
    return;
  }
  list.innerHTML = drafts.map(draft => `<button class="message-row" data-draft-id="${escapeHtml(draft.id)}">
    <div class="message-row-top"><span class="message-sender">${escapeHtml(draft.recipient || 'No recipient')}</span><span class="message-date">${escapeHtml(niceDate(draft.updatedAt))}</span></div>
    <div class="message-subject">${escapeHtml(draft.subject || '(no subject)')}</div>
    <div class="message-preview">${escapeHtml(draft.body || 'Empty draft')}</div>
  </button>`).join('');
}

async function openMessage(uid) {
  state.selectedUid = String(uid);
  renderMessageList();
  $('#messagePanel').innerHTML = '<div class="loading-state"><span class="loading-ring"></span> DECRYPTING MESSAGE VIEW…</div>';
  if (window.innerWidth <= 520) workspace.classList.add('show-message');
  try {
    const data = await api(`/messages/${encodeURIComponent(uid)}?folder=${encodeURIComponent(state.folder)}`);
    state.selectedMessage = data.message;
    renderOpenMessage(data.message);
    const local = state.messages.find(message => message.uid === String(uid));
    if (local) local.unread = false;
    renderMessageList();
  } catch (error) {
    $('#messagePanel').innerHTML = `<div class="empty-list">${escapeHtml(error.message)}</div>`;
    toast(error.message, 4500);
  }
}

function findFolderByRole(role) {
  if (role === 'sent') return state.folders.find(folder => folder.specialUse === '\\Sent' || folderLabel(folder) === 'Sent');
  if (role === 'trash') return state.folders.find(folder => folder.specialUse === '\\Trash' || folderLabel(folder) === 'Trash');
  if (role === 'archive') return state.folders.find(folder => folder.specialUse === '\\Archive' || folderLabel(folder) === 'Archive');
  return null;
}

function renderOpenMessage(message) {
  const fromInitials = (message.from || 'CM').replace(/<[^>]*>/g, '').trim().split(/\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase() || 'CM';
  const attachments = (message.attachments || []).map(file => `<a class="attachment-link" href="/api/messages/${encodeURIComponent(message.uid)}/attachments/${file.index}?folder=${encodeURIComponent(state.folder)}"><span>↧</span>${escapeHtml(file.filename)} <span>${formatBytes(file.size)}</span></a>`).join('');
  const archive = findFolderByRole('archive');
  const actions = `<div class="message-actions">
    <button class="message-action" data-action="back">← Back</button>
    <button class="message-action" data-action="reply">↶ Reply</button>
    <button class="message-action" data-action="unread">Mark unread</button>
    ${archive ? '<button class="message-action" data-action="archive">Archive</button>' : ''}
    <span class="spacer"></span>
    <button class="message-action danger" data-action="delete">${findFolderByRole('trash') && state.folder !== findFolderByRole('trash').path ? 'Move to trash' : 'Delete'}</button>
  </div>`;
  $('#messagePanel').innerHTML = `<article class="open-message">
    ${actions}
    <h1 class="open-subject">${escapeHtml(message.subject)}</h1>
    <div class="open-meta"><div class="sender-avatar">${escapeHtml(fromInitials.slice(0, 2))}</div><div class="open-meta-content"><div class="open-from">${escapeHtml(message.from)}</div><div class="open-recipient">To: ${escapeHtml(message.to || '—')}${message.cc ? ` · Cc: ${escapeHtml(message.cc)}` : ''}</div></div><div class="open-date">${escapeHtml(niceDate(message.date, true))}</div></div>
    <div class="open-body"></div>
    ${attachments ? `<div class="attachment-list">${attachments}</div>` : ''}
  </article>`;
  $('.open-body', $('#messagePanel')).textContent = message.text || '(This message has no plain-text content.)';
}

function formatBytes(bytes) {
  const size = Number(bytes || 0);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

async function handleMessageAction(action) {
  const message = state.selectedMessage;
  if (!message) return;
  const uid = message.uid;
  const folder = state.folder;
  try {
    if (action === 'back') {
      workspace.classList.remove('show-message');
      return;
    }
    if (action === 'reply') {
      openCompose({ recipient: message.from || '', subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`, body: `\n\n—— Original message ——\n${message.text || ''}` });
      return;
    }
    if (action === 'unread') {
      await api(`/messages/${encodeURIComponent(uid)}/read`, { method: 'POST', body: { folder, read: false } });
      toast('Marked as unread.');
      await loadMessages();
      $('#messagePanel').innerHTML = emptyMessageMarkup();
      state.selectedUid = null;
      state.selectedMessage = null;
      return;
    }
    if (action === 'archive') {
      const archive = findFolderByRole('archive');
      if (!archive) return toast('No Archive folder exists on this mail server.');
      await api(`/messages/${encodeURIComponent(uid)}/move`, { method: 'POST', body: { folder, destination: archive.path } });
      toast('Message archived.');
    }
    if (action === 'delete') {
      const trash = findFolderByRole('trash');
      if (trash && folder !== trash.path) {
        await api(`/messages/${encodeURIComponent(uid)}/move`, { method: 'POST', body: { folder, destination: trash.path } });
        toast('Message moved to trash.');
      } else {
        if (!window.confirm('Permanently delete this message?')) return;
        await api(`/messages/${encodeURIComponent(uid)}?folder=${encodeURIComponent(folder)}`, { method: 'DELETE' });
        toast('Message deleted.');
      }
    }
    state.selectedUid = null;
    state.selectedMessage = null;
    $('#messagePanel').innerHTML = emptyMessageMarkup();
    await loadMessages();
  } catch (error) { toast(error.message, 5000); }
}

function openCompose(draft = null) {
  state.composeDraftId = draft && draft.id ? draft.id : null;
  $('#composeTitle').textContent = state.composeDraftId ? 'Edit draft' : 'New message';
  $('#composeTo').value = draft?.recipient || '';
  $('#composeCc').value = draft?.cc || '';
  $('#composeSubject').value = draft?.subject || '';
  $('#composeBody').value = draft?.body || '';
  $('#composeAttachments').value = '';
  $('#attachmentNames').textContent = 'No files selected';
  $('#draftStatus').textContent = state.composeDraftId ? 'SAVED DRAFT' : 'PRIVATE DRAFT';
  $('#composeDialog').showModal();
  setTimeout(() => $('#composeTo').focus(), 40);
}

function closeDialog(id) {
  const dialog = document.getElementById(id);
  if (dialog?.open) dialog.close();
}

async function saveDraft() {
  const button = $('#saveDraftButton');
  setBusy(button, true, 'Saving…');
  try {
    const result = await api('/drafts', { method: 'POST', body: {
      id: state.composeDraftId || undefined,
      recipient: $('#composeTo').value.trim(),
      cc: $('#composeCc').value.trim(),
      subject: $('#composeSubject').value,
      body: $('#composeBody').value
    } });
    state.composeDraftId = result.id;
    $('#draftStatus').textContent = 'SAVED TO PRIVATE VAULT';
    toast('Draft saved.');
    if (state.folder === 'DRAFTS') await loadDrafts();
  } catch (error) { toast(error.message); }
  finally { setBusy(button, false); }
}

async function sendMessage(event) {
  event.preventDefault();
  const button = $('#sendButton');
  const form = new FormData();
  form.append('to', $('#composeTo').value.trim());
  form.append('cc', $('#composeCc').value.trim());
  form.append('subject', $('#composeSubject').value);
  form.append('text', $('#composeBody').value);
  for (const file of $('#composeAttachments').files) form.append('attachments', file);
  setBusy(button, true, 'Sending…');
  try {
    const result = await api('/send', { method: 'POST', body: form });
    if (state.composeDraftId) await api(`/drafts/${encodeURIComponent(state.composeDraftId)}`, { method: 'DELETE' });
    closeDialog('composeDialog');
    state.composeDraftId = null;
    toast(result.sentCopySaved ? 'Message sent and saved to Sent.' : 'Message sent. Sent-folder copy was not available.');
    if (state.folder === 'DRAFTS') await loadDrafts();
    if (state.folder === state.folderMap.SENT) await loadMessages();
  } catch (error) { toast(error.message, 5000); }
  finally { setBusy(button, false); }
}

async function openSettings() {
  try {
    const me = await api('/me');
    state.user = me;
    $('#settingsEmail').textContent = me.email;
    renderSecurityState(me.twoFactorEnabled);
    $('#settingsDialog').showModal();
  } catch (error) { toast(error.message); }
}

function renderSecurityState(enabled) {
  $('#twoFactorBadge').textContent = enabled ? 'ENABLED' : 'NOT ENABLED';
  $('#twoFactorBadge').classList.toggle('enabled', Boolean(enabled));
  $('#twoFactorStatus').classList.toggle('hidden', Boolean(enabled));
  $('#twoFactorSetup').classList.add('hidden');
  $('#recoveryCodes').classList.add('hidden');
  $('#disableTwoFactor').classList.toggle('hidden', !enabled);
  $('#setupTwoFactorButton').classList.toggle('hidden', Boolean(enabled));
  $('#setupTwoFactorButton').textContent = enabled ? '2FA active' : 'Set up 2FA ↗';
}

async function startTwoFactorSetup() {
  try {
    const result = await api('/2fa/setup', { method: 'POST', body: {} });
    $('#twoFactorQr').src = result.qr;
    $('#twoFactorSecret').textContent = result.secret;
    $('#twoFactorSetup').classList.remove('hidden');
    $('#setupTwoFactorButton').classList.add('hidden');
    $('#enableCode').focus();
  } catch (error) { toast(error.message); }
}

async function enableTwoFactor() {
  const code = $('#enableCode').value.trim();
  const button = $('#enableTwoFactorButton');
  setBusy(button, true, 'Verifying…');
  try {
    const result = await api('/2fa/enable', { method: 'POST', body: { code } });
    $('#twoFactorSetup').classList.add('hidden');
    $('#twoFactorStatus').classList.add('hidden');
    $('#twoFactorBadge').textContent = 'ENABLED';
    $('#twoFactorBadge').classList.add('enabled');
    $('#disableTwoFactor').classList.remove('hidden');
    $('#recoveryCodeList').innerHTML = result.recoveryCodes.map(codeValue => `<code>${escapeHtml(codeValue)}</code>`).join('');
    $('#recoveryCodes').classList.remove('hidden');
    $('#setupTwoFactorButton').classList.add('hidden');
    state.user.twoFactorEnabled = true;
    toast('Two-factor authentication enabled. Save your recovery codes.');
  } catch (error) { toast(error.message); }
  finally { setBusy(button, false); }
}

async function disableTwoFactor() {
  const code = $('#disableCode').value.trim();
  const button = $('#disableTwoFactorButton');
  setBusy(button, true, 'Verifying…');
  try {
    await api('/2fa/disable', { method: 'POST', body: { code } });
    $('#disableCode').value = '';
    state.user.twoFactorEnabled = false;
    renderSecurityState(false);
    toast('Two-factor authentication disabled.');
  } catch (error) { toast(error.message); }
  finally { setBusy(button, false); }
}

async function updatePassword(event) {
  event.preventDefault();
  const button = $('#passwordForm button[type="submit"]');
  setBusy(button, true, 'Updating…');
  try {
    await api('/account/password', { method: 'POST', body: {
      currentPassword: $('#currentPassword').value,
      newPassword: $('#newPassword').value
    } });
    $('#passwordForm').reset();
    toast('App sign-in password updated.');
  } catch (error) { toast(error.message); }
  finally { setBusy(button, false); }
}

async function logout() {
  try { await api('/logout', { method: 'POST', body: {} }); } catch { /* clear local view regardless */ }
  state.user = null;
  state.selectedMessage = null;
  state.selectedUid = null;
  state.messages = [];
  state.drafts = [];
  state.loginNeeds2fa = false;
  loginForm.reset();
  $('#loginCodeWrap').classList.add('hidden');
  $('#loginPassword').disabled = false;
  $('#authTitle').innerHTML = 'Your space.<br><em>Your signal.</em>';
  $('#authCopy').textContent = 'A private channel for CRAZY MEDIA. Access is restricted to authorised accounts.';
  $('#loginButton').innerHTML = '<span>ENTER PRIVATE MAIL</span><span class="button-arrow">↗</span>';
  loginError.textContent = '';
  closeDialog('settingsDialog');
  showLogin();
}

// Login flow: password first, authenticator challenge second when enabled.
loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#loginButton');
  loginError.textContent = '';
  setBusy(button, true, 'VERIFYING…');
  try {
    if (state.loginNeeds2fa) {
      const result = await api('/login/verify', { method: 'POST', body: { code: $('#loginCode').value.trim() } });
      state.loginNeeds2fa = false;
      await showApp(result);
      return;
    }
    const email = $('#loginEmail').value.trim().toLowerCase();
    const password = $('#loginPassword').value;
    const result = await api('/login', { method: 'POST', body: { email, password } });
    if (result.needs2fa) {
      state.loginNeeds2fa = true;
      state.loginPassword = password;
      $('#loginCodeWrap').classList.remove('hidden');
      $('#loginPassword').disabled = true;
      $('#authTitle').innerHTML = 'Verify your<br><em>identity.</em>';
      $('#authCopy').textContent = 'Enter the current code from your authenticator app, or use one of your recovery codes.';
      $('#loginButton').innerHTML = '<span>VERIFY & ENTER</span><span class="button-arrow">↗</span>';
      $('#loginCode').focus();
      return;
    }
    await showApp(result);
  } catch (error) {
    loginError.textContent = error.message;
  } finally {
    setBusy(button, false);
    if (state.loginNeeds2fa) $('#loginButton').innerHTML = '<span>VERIFY & ENTER</span><span class="button-arrow">↗</span>';
  }
});

// Navigation and message interactions.
$('#folderNav').addEventListener('click', async event => {
  const button = event.target.closest('[data-folder]');
  if (!button) return;
  const key = button.dataset.folder;
  state.folder = key === 'SENT' ? state.folderMap.SENT : key;
  state.search = '';
  $('#searchInput').value = '';
  await loadCurrentFolder();
});
$('#extraFolders').addEventListener('click', async event => {
  const button = event.target.closest('[data-folder]');
  if (!button) return;
  state.folder = button.dataset.folder;
  state.search = '';
  $('#searchInput').value = '';
  await loadCurrentFolder();
});
$('#messageList').addEventListener('click', event => {
  const messageButton = event.target.closest('[data-uid]');
  const draftButton = event.target.closest('[data-draft-id]');
  if (messageButton) openMessage(messageButton.dataset.uid);
  if (draftButton) {
    const draft = state.drafts.find(item => item.id === draftButton.dataset.draftId);
    if (draft) openCompose(draft);
  }
});
$('#messagePanel').addEventListener('click', event => {
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action) handleMessageAction(action);
});
$('#composeButton').addEventListener('click', () => openCompose());
$('#composeForm').addEventListener('submit', sendMessage);
$('#saveDraftButton').addEventListener('click', saveDraft);
$('#composeAttachments').addEventListener('change', event => {
  const files = Array.from(event.target.files || []);
  $('#attachmentNames').textContent = files.length ? files.map(file => file.name).join(', ') : 'No files selected';
});
$('#settingsButton').addEventListener('click', openSettings);
$('#accountMenu').addEventListener('click', openSettings);
$('#setupTwoFactorButton').addEventListener('click', startTwoFactorSetup);
$('#enableTwoFactorButton').addEventListener('click', enableTwoFactor);
$('#disableTwoFactorButton').addEventListener('click', disableTwoFactor);
$('#passwordForm').addEventListener('submit', updatePassword);
$('#logoutButton').addEventListener('click', logout);
$('#refreshButton').addEventListener('click', async () => {
  if (state.folder === 'DRAFTS') await loadDrafts();
  else await loadMessages();
  toast('Mailbox refreshed.', 1500);
});
let searchTimer;
$('#searchInput').addEventListener('input', event => {
  state.search = event.target.value;
  if (state.folder === 'DRAFTS') { renderDraftList(); return; }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadMessages(1), 350);
});
$('#loadOlderButton').addEventListener('click', () => loadMessages(state.page + 1));
$('#listOptions').addEventListener('click', () => toast('Messages are shown newest first.'));
$$('[data-close]').forEach(button => button.addEventListener('click', () => closeDialog(button.dataset.close)));
$('#copySecretButton').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#twoFactorSecret').textContent); toast('Setup key copied.'); }
  catch { toast('Clipboard access was blocked by the browser.'); }
});
$('#copyRecoveryButton').addEventListener('click', async () => {
  const codes = $$('#recoveryCodeList code').map(item => item.textContent).join('\n');
  try { await navigator.clipboard.writeText(codes); toast('Recovery codes copied.'); }
  catch { toast('Clipboard access was blocked by the browser.'); }
});

// Keyboard shortcuts.
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    $('#searchInput').focus();
  }
  if (event.key === 'Escape') {
    if (workspace.classList.contains('show-message') && window.innerWidth <= 520) workspace.classList.remove('show-message');
  }
});

$('#authYear').textContent = new Date().getFullYear();
(async function boot() {
  try {
    const me = await api('/me');
    await showApp(me);
  } catch {
    showLogin();
  }
})();

setInterval(() => {
  if (document.visibilityState !== 'visible' || !state.user || $('#composeDialog').open || $('#settingsDialog').open) return;
  if (state.folder === 'DRAFTS') loadDrafts();
  else if (!state.selectedMessage) loadMessages();
}, 60000);
