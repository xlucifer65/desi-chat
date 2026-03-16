/* ── DesiChat Client ─────────────────────────────────────────────────── */

// ── Fingerprint ────────────────────────────────────────────────────────
function getFingerprint() {
  let fp = localStorage.getItem('dc_fp');
  if (!fp) {
    fp = crypto.randomUUID
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
          const r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
    localStorage.setItem('dc_fp', fp);
  }
  return fp;
}

// ── State ──────────────────────────────────────────────────────────────
let mySocketId    = null;
let myName        = 'You';
let myGender      = 'unset';
let strangerName  = 'Stranger';
let typingTimer   = null;
let isTyping      = false;
let inChat        = false;

// ── DOM refs ───────────────────────────────────────────────────────────
const screens = {
  landing: document.getElementById('screen-landing'),
  chat:    document.getElementById('screen-chat'),
  waiting: document.getElementById('screen-waiting'),
};
const nameInput          = document.getElementById('name-input');
const onlineNum          = document.getElementById('online-num');
const messagesEl         = document.getElementById('messages');
const msgInput           = document.getElementById('msg-input');
const charCount          = document.getElementById('char-count');
const statusDot          = document.getElementById('status-dot');
const statusText         = document.getElementById('status-text');
const typingIndicator    = document.getElementById('typing-indicator');
const warnBar            = document.getElementById('warn-bar');
const sidebarMyName      = document.getElementById('sidebar-myname');
const sidebarMyGender    = document.getElementById('sidebar-mygender');
const sidebarStranger    = document.getElementById('sidebar-strangername');
const sidebarStrangerG   = document.getElementById('sidebar-strangergender');
const strangerNameBar    = document.getElementById('stranger-name-bar');

// ── Gender selection ───────────────────────────────────────────────────
document.querySelectorAll('.gender-card').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.gender-card').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    myGender = btn.dataset.gender;
  });
});

function genderLabel(g) {
  return g === 'male' ? '♂ Male' : g === 'female' ? '♀ Female' : '';
}

// ── Screen helper ──────────────────────────────────────────────────────
function showScreen(name) {
  Object.entries(screens).forEach(([k, el]) => {
    el.classList.toggle('active', k === name);
  });
  if (name === 'chat') msgInput.focus();
}

// ── Socket ─────────────────────────────────────────────────────────────
const socket = io();

socket.on('connect', () => { mySocketId = socket.id; });

socket.on('stats:online', count => {
  onlineNum.textContent = count.toLocaleString();
});

socket.on('chat:waiting', () => {
  showScreen('waiting');
  inChat = false;
});

socket.on('chat:start', ({ strangerName: sName, strangerGender: sGender }) => {
  strangerName = sName || 'Anonymous';
  inChat = true;
  showScreen('chat');
  clearMessages();
  setStatus('green', 'Connected');

  sidebarMyName.textContent    = myName;
  sidebarMyGender.textContent  = genderLabel(myGender);
  sidebarStranger.textContent  = strangerName;
  sidebarStrangerG.textContent = genderLabel(sGender || 'unset');

  const gBadge = sGender && sGender !== 'unset' ? ` · ${genderLabel(sGender)}` : '';
  strangerNameBar.textContent = `${strangerName}${gBadge}`;

  appendSystem(`🙏 You are now connected with ${strangerName}. Say Namaste!`);
  msgInput.focus();
});

socket.on('chat:message', ({ from, text }) => {
  appendMessage(text, from === mySocketId ? 'me' : 'them', from === mySocketId ? myName : strangerName);
});

socket.on('chat:typing', (typing) => {
  typingIndicator.classList.toggle('visible', typing);
  scrollToBottom();
});

socket.on('chat:stranger_left', () => {
  inChat = false;
  setStatus('red', `${strangerName} disconnected`);
  appendSystem(`${strangerName} has left. Click Next to find someone new.`);
  typingIndicator.classList.remove('visible');
  strangerNameBar.textContent = '';
  sidebarStranger.textContent  = '—';
  sidebarStrangerG.textContent = '';
});

socket.on('chat:warn', msg => showWarn(msg));

// ── Start ──────────────────────────────────────────────────────────────
document.getElementById('btn-start').addEventListener('click', startChat);
nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') startChat(); });

function startChat() {
  myName = nameInput.value.trim() || 'Anonymous';
  socket.emit('chat:find', {
    name:        myName,
    gender:      myGender,
    fingerprint: getFingerprint(),
  });
  showScreen('waiting');
}

// ── Buttons ────────────────────────────────────────────────────────────
document.getElementById('btn-cancel').addEventListener('click', () => {
  socket.emit('chat:stop');
  showScreen('landing');
});

function doSkip() {
  socket.emit('chat:skip');
  clearMessages();
  strangerNameBar.textContent  = '';
  sidebarStranger.textContent  = '—';
  sidebarStrangerG.textContent = '';
  setStatus('orange', 'Finding next...');
  showScreen('waiting');
}
function doStop() {
  socket.emit('chat:stop');
  inChat = false;
  showScreen('landing');
}

document.getElementById('btn-skip').addEventListener('click', doSkip);
document.getElementById('btn-stop').addEventListener('click', doStop);
document.getElementById('btn-skip-mob').addEventListener('click', doSkip);
document.getElementById('btn-stop-mob').addEventListener('click', doStop);
document.getElementById('btn-send').addEventListener('click', sendMessage);

// ── Textarea ───────────────────────────────────────────────────────────
msgInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});

msgInput.addEventListener('input', () => {
  const len = msgInput.value.length;
  charCount.textContent = `${len} / 300`;
  charCount.classList.toggle('warn', len > 250);
  msgInput.style.height = 'auto';
  msgInput.style.height = Math.min(msgInput.scrollHeight, 100) + 'px';

  if (!isTyping) { isTyping = true; socket.emit('chat:typing', true); }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => { isTyping = false; socket.emit('chat:typing', false); }, 1500);
});

// ── Send ───────────────────────────────────────────────────────────────
function sendMessage() {
  const text = msgInput.value.trim();
  if (!text || !inChat) return;
  socket.emit('chat:message', { text });
  msgInput.value = '';
  msgInput.style.height = 'auto';
  charCount.textContent = '0 / 300';
  clearTimeout(typingTimer);
  isTyping = false;
  socket.emit('chat:typing', false);
}

// ── Rendering ──────────────────────────────────────────────────────────
function appendMessage(text, side, sender) {
  const wrap = document.createElement('div');
  wrap.className = `msg-wrap ${side}`;

  const senderEl = document.createElement('div');
  senderEl.className = 'msg-sender';
  senderEl.textContent = sender;

  const bubble = document.createElement('div');
  bubble.className = 'msg';
  bubble.textContent = text;

  wrap.appendChild(senderEl);
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

function appendSystem(text) {
  const div = document.createElement('div');
  div.className = 'msg-system';
  div.textContent = text;
  messagesEl.appendChild(div);
  scrollToBottom();
}

function clearMessages() { messagesEl.innerHTML = ''; }
function scrollToBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }

function setStatus(color, text) {
  statusDot.className = `status-dot ${color}`;
  statusText.textContent = text;
}

function showWarn(msg) {
  warnBar.textContent = `⚠️ ${msg}`;
  warnBar.classList.add('visible');
  setTimeout(() => warnBar.classList.remove('visible'), 4000);
}
