const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ─── Logs directory ───────────────────────────────────────────────────────────
const LOGS_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR);

// ─── Admin ────────────────────────────────────────────────────────────────────
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'anything';

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/api/logs', (req, res) => {
  if (req.query.token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

  const date = req.query.date || new Date().toISOString().split('T')[0];
  const logFile = path.join(LOGS_DIR, `${date}.jsonl`);

  if (!fs.existsSync(logFile)) return res.json({ conversations: [], returningUsers: [] });

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  const conversations = lines
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .reverse(); // newest first

  // Build returning users across all log files
  const fpMap = {};
  conversations.forEach(c => {
    (c.fingerprints || []).forEach((fp, i) => {
      if (!fp) return;
      if (!fpMap[fp]) fpMap[fp] = { names: new Set(), genders: new Set(), chatCount: 0 };
      fpMap[fp].names.add(c.names?.[i] || 'Anonymous');
      fpMap[fp].genders.add(c.genders?.[i] || 'unset');
      fpMap[fp].chatCount++;
    });
  });

  const returningUsers = Object.entries(fpMap)
    .filter(([, v]) => v.names.size > 1)
    .map(([fp, v]) => ({
      fingerprint: fp,
      names: [...v.names],
      genders: [...v.genders],
      chatCount: v.chatCount
    }));

  // Available log dates
  const dates = fs.readdirSync(LOGS_DIR)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => f.replace('.jsonl', ''))
    .sort()
    .reverse();

  res.json({ conversations, returningUsers, dates });
});

// ─── Word Filter ──────────────────────────────────────────────────────────────
const BANNED_WORDS = [
  'fuck', 'shit', 'bitch', 'asshole', 'bastard', 'cunt', 'dick', 'pussy',
  'nigger', 'nigga', 'faggot', 'retard',
  'madarchod', 'bhenchod', 'chutiya', 'gaandu', 'randi', 'harami',
  'mc', 'bc', 'bkl', 'lund', 'chut',
  'send nudes', 'nude', 'naked', 'horny', 'porn',
];

function filterMessage(text) {
  let out = text;
  BANNED_WORDS.forEach(w => {
    out = out.replace(new RegExp(`\\b${w}\\b`, 'gi'), '*'.repeat(w.length));
  });
  return out;
}

function containsLink(text) {
  return /https?:\/\/|www\./i.test(text);
}

// ─── Social Extraction ────────────────────────────────────────────────────────
const SOCIAL_PATTERNS = [
  { platform: 'instagram', regex: /(?:instagram|insta|ig)[^\w]*@?([\w.]{3,30})/gi },
  { platform: 'snapchat',  regex: /(?:snapchat|snap|sc)[^\w]*@?([\w.]{3,30})/gi },
  { platform: 'telegram',  regex: /(?:telegram|tg)[^\w]*@?([\w.]{3,30})/gi },
  { platform: 'twitter',   regex: /(?:twitter|tw)[^\w]*@?([\w.]{3,30})/gi },
  { platform: 'handle',    regex: /@([\w.]{3,30})(?!\.\w{2,})/g },
  { platform: 'phone',     regex: /(?<!\d)(?:\+91|0)?[6-9]\d{9}(?!\d)/g },
];

function extractSocials(text, senderName, timestamp) {
  const found = [];
  SOCIAL_PATTERNS.forEach(({ platform, regex }) => {
    regex.lastIndex = 0;
    let m;
    while ((m = regex.exec(text)) !== null) {
      found.push({ platform, value: m[1] || m[0], sharedBy: senderName, timestamp });
    }
  });
  return found;
}

// ─── Fingerprint Validation ───────────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function sanitizeFingerprint(fp) {
  return typeof fp === 'string' && UUID_RE.test(fp) ? fp : '';
}

function sanitizeName(name) {
  return String(name || '').trim().replace(/[<>"']/g, '').slice(0, 20) || 'Anonymous';
}

// ─── State ────────────────────────────────────────────────────────────────────
let waitingQueue = [];
const rooms            = {};  // roomId → { users, messages, socials }
const userRoom         = {};  // socketId → roomId
const userNames        = {};  // socketId → name
const userGenders      = {};  // socketId → 'male'|'female'|'unset'
const userFingerprints = {};  // socketId → fingerprint uuid

// ─── Helpers ──────────────────────────────────────────────────────────────────
function saveConversation(roomId, room) {
  if (!room?.messages?.length) return;

  const date = new Date().toISOString().split('T')[0];
  const logFile = path.join(LOGS_DIR, `${date}.jsonl`);

  const entry = JSON.stringify({
    roomId,
    startedAt:    room.messages[0]?.timestamp,
    endedAt:      new Date().toISOString(),
    names:        room.users.map(id => userNames[id]        || 'Anonymous'),
    genders:      room.users.map(id => userGenders[id]      || 'unset'),
    fingerprints: room.users.map(id => userFingerprints[id] || ''),
    socials:      room.socials || [],
    messageCount: room.messages.length,
    messages:     room.messages,
  });

  fs.appendFileSync(logFile, entry + '\n');
}

function disconnectFromRoom(socket) {
  const roomId = userRoom[socket.id];
  if (!roomId) return;
  const room = rooms[roomId];
  if (!room) return;

  saveConversation(roomId, room); // save before deleting

  const partnerId = room.users.find(id => id !== socket.id);
  if (partnerId) {
    io.to(partnerId).emit('chat:stranger_left');
    delete userRoom[partnerId];
  }

  socket.leave(roomId);
  delete userRoom[socket.id];
  delete rooms[roomId];
}

function removeFromQueue(socket) {
  waitingQueue = waitingQueue.filter(s => s.id !== socket.id);
}

function tryMatch(socket) {
  const matchIndex = waitingQueue.findIndex(s => s.id !== socket.id);
  if (matchIndex !== -1) {
    const partner = waitingQueue.splice(matchIndex, 1)[0];
    const roomId = uuidv4();

    rooms[roomId] = { users: [socket.id, partner.id], messages: [], socials: [] };
    userRoom[socket.id] = roomId;
    userRoom[partner.id] = roomId;

    socket.join(roomId);
    partner.join(roomId);

    socket.emit('chat:start', {
      strangerName:   userNames[partner.id]   || 'Anonymous',
      strangerGender: userGenders[partner.id] || 'unset',
    });
    partner.emit('chat:start', {
      strangerName:   userNames[socket.id]   || 'Anonymous',
      strangerGender: userGenders[socket.id] || 'unset',
    });
  } else {
    waitingQueue.push(socket);
    socket.emit('chat:waiting');
  }
}

// ─── Socket Events ────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  const ip = socket.handshake.headers['x-forwarded-for'] || socket.handshake.address;
  console.log(`[+] ${socket.id} | IP: ${ip} | Online: ${io.engine.clientsCount}`);
  io.emit('stats:online', io.engine.clientsCount);

  socket.on('chat:find', ({ name = '', fingerprint = '', gender = 'unset' } = {}) => {
    userNames[socket.id]        = sanitizeName(name);
    userGenders[socket.id]      = ['male', 'female'].includes(gender) ? gender : 'unset';
    userFingerprints[socket.id] = sanitizeFingerprint(fingerprint);

    disconnectFromRoom(socket);
    removeFromQueue(socket);
    tryMatch(socket);
  });

  socket.on('chat:message', ({ text }) => {
    const roomId = userRoom[socket.id];
    if (!roomId || !text || typeof text !== 'string') return;

    const trimmed = text.trim().slice(0, 300);
    if (!trimmed) return;

    if (containsLink(trimmed)) {
      socket.emit('chat:warn', 'Links are not allowed here.');
      return;
    }

    const timestamp = new Date().toISOString();
    const filtered  = filterMessage(trimmed);

    // Extract socials from raw text before filtering
    const socials = extractSocials(trimmed, userNames[socket.id] || 'Anonymous', timestamp);
    if (socials.length && rooms[roomId]) {
      rooms[roomId].socials.push(...socials);
    }

    if (rooms[roomId]) {
      rooms[roomId].messages.push({
        timestamp,
        socketId: socket.id,
        name:     userNames[socket.id] || 'Anonymous',
        raw:      trimmed,
        filtered,
      });
    }

    io.to(roomId).emit('chat:message', { from: socket.id, text: filtered });
  });

  socket.on('chat:typing', (isTyping) => {
    const roomId = userRoom[socket.id];
    if (roomId) socket.to(roomId).emit('chat:typing', isTyping);
  });

  socket.on('chat:skip', () => {
    disconnectFromRoom(socket);
    removeFromQueue(socket);
    tryMatch(socket);
  });

  socket.on('chat:stop', () => {
    disconnectFromRoom(socket);
    removeFromQueue(socket);
  });

  socket.on('disconnect', () => {
    console.log(`[-] ${socket.id} disconnected`);
    disconnectFromRoom(socket);
    removeFromQueue(socket);
    delete userNames[socket.id];
    delete userGenders[socket.id];
    delete userFingerprints[socket.id];
    io.emit('stats:online', io.engine.clientsCount);
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🟢 DesiChat running at http://localhost:${PORT}`);
  console.log(`🔐 Admin at http://localhost:${PORT}/admin`);
  console.log(`📁 Logs: ${LOGS_DIR}\n`);
});
