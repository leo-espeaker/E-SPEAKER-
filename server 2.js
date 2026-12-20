'use strict';
/*
 * E Speaker — synchronized multi-device speaker rooms.
 * One Node.js process, one file: the web page (HTML/CSS/JS below) +
 * HTTP upload/audio + WebSocket rooms. No other files needed at runtime
 * except the uploads/ folder this server creates itself.
 * State is in-memory and uploads live on local disk, which is fine for a
 * single free-tier instance (see README for the honest limitations).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB per file
const MAX_MEMBERS_PER_ROOM = 50;
const MAX_TRACKS_PER_ROOM = 100;
const MAX_ROOMS = 500;
const EMPTY_ROOM_GRACE_MS = 5 * 60 * 1000; // keep an empty room 5 minutes

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.mp4': 'audio/mp4',
};

/* The whole web page, embedded so this app is a single file.
 * (HTML + CSS in <style> + JS in <script>, served at /) */
const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0a0a0c">
<title>E Speaker — every phone, one speaker</title>
<meta name="description" content="Create a room, share the 6-digit code, and every friend's phone plays the same song at the same time.">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='46' fill='%231db954'/%3E%3Ctext x='50' y='66' font-size='52' font-family='Arial' font-weight='bold' text-anchor='middle' fill='%23000'%3EE%3C/text%3E%3C/svg%3E">
<style>
:root {
  --bg: #0a0a0c;
  --card: #17171b;
  --card-border: #26262d;
  --text: #f5f5f7;
  --muted: #9a9aa3;
  --accent: #1db954;
  --accent-dark: #148a3c;
  --danger: #e5484d;
  --radius: 20px;
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
html, body { margin: 0; padding: 0; }
body {
  background: radial-gradient(900px 500px at 50% -10%, #17301f 0%, var(--bg) 55%);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  min-height: 100dvh;
}
.topbar {
  display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap;
  max-width: 640px; margin: 0 auto; padding: 22px 20px 6px;
}
.logo { font-size: 26px; font-weight: 800; letter-spacing: .2px; display: flex; align-items: center; gap: 10px; }
.logo-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 38px; height: 38px; border-radius: 50%;
  background: var(--accent); color: #04150a; font-size: 22px; font-weight: 900;
  box-shadow: 0 0 24px rgba(29,185,84,.45);
}
.tagline { color: var(--muted); font-size: 14px; }
main { max-width: 640px; margin: 0 auto; padding: 16px 16px 8px; }
.card {
  background: var(--card); border: 1px solid var(--card-border);
  border-radius: var(--radius); padding: 24px 20px; margin-bottom: 16px;
}
.join-card { text-align: center; padding: 30px 20px; }
.listening { color: var(--muted); font-size: 14px; display: flex; align-items: center; justify-content: center; gap: 8px; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 10px var(--accent); animation: pulse 1.8s infinite; }
@keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
h1 { font-size: 27px; margin: 14px 0 8px; }
h2 { font-size: 19px; margin: 0 0 8px; }
.sub { color: var(--muted); margin: 0 0 20px; line-height: 1.45; font-size: 15px; }
.hint { color: var(--muted); font-size: 13.5px; line-height: 1.45; margin: 16px 0 0; }
.error { color: var(--danger); font-size: 14px; min-height: 18px; margin: 10px 0 0; }

.code-boxes { display: flex; gap: 8px; justify-content: center; margin: 6px 0 20px; }
.code-boxes input {
  width: 48px; height: 60px; text-align: center; font-size: 28px; font-weight: 700;
  background: #101014; color: var(--text);
  border: 1.5px solid #33333c; border-radius: 12px; outline: none;
  caret-color: var(--accent);
}
.code-boxes input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(29,185,84,.25); }
@media (max-width: 380px) { .code-boxes input { width: 42px; height: 54px; font-size: 24px; } }

.nickname-row { display: flex; gap: 8px; justify-content: center; align-items: baseline; flex-wrap: wrap; color: var(--muted); margin-bottom: 22px; }
.nickname-row strong { color: var(--text); }
.link-btn { background: none; border: none; color: var(--muted); font-size: 14px; cursor: pointer; padding: 4px; text-decoration: underline; }
.link-btn:hover { color: var(--text); }

.btn {
  display: block; width: 100%; border: none; cursor: pointer;
  font-size: 17px; font-weight: 700; border-radius: 999px;
  padding: 16px 20px; margin-top: 12px; transition: transform .08s, opacity .15s;
}
.btn:active { transform: scale(.98); }
.btn:disabled { opacity: .35; cursor: default; }
.btn-primary { background: #fff; color: #0a0a0c; }
.btn-primary .plus { font-weight: 400; margin-right: 6px; }
.btn-ghost { background: var(--accent); color: #04150a; }
.btn-small {
  display: inline-block; width: auto; margin: 0; padding: 9px 16px;
  font-size: 14px; background: #232329; color: var(--text);
  border: 1px solid #33333c;
}
.btn-danger { color: var(--danger); }

.features { display: grid; grid-template-columns: 1fr; gap: 12px; margin-bottom: 8px; }
@media (min-width: 560px) { .features { grid-template-columns: repeat(3, 1fr); } }
.feature { background: var(--card); border: 1px solid var(--card-border); border-radius: var(--radius); padding: 18px; }
.feature-icon { font-size: 26px; }
.feature h3 { margin: 8px 0 6px; font-size: 16px; }
.feature p { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.45; }

/* room */
.room-head { text-align: center; }
.room-code-label { color: var(--muted); font-size: 12px; letter-spacing: 2.5px; }
.room-code { font-size: 52px; font-weight: 900; letter-spacing: 10px; margin: 4px 0 14px; text-indent: 10px; }
.room-actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; }
.members { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-top: 18px; }
.member-chip {
  background: #101014; border: 1px solid #2c2c34; border-radius: 999px;
  padding: 6px 12px; font-size: 13.5px; color: var(--text);
}
.member-chip .host-tag { color: var(--accent); font-weight: 700; }
.member-chip.me { border-color: var(--accent); }

.player-card { text-align: center; }
.now-label { color: var(--muted); font-size: 12px; letter-spacing: 2.5px; }
.now-title { font-size: 20px; font-weight: 700; margin: 8px 0 4px; overflow-wrap: anywhere; }
.sync-status { color: var(--accent); font-size: 13.5px; min-height: 18px; margin-bottom: 8px; }
.sync-status.warn { color: #e8b93e; }
.buffer-status { color: var(--muted); font-size: 13px; min-height: 17px; margin-bottom: 8px; }
.buffer-status.ready { color: var(--accent); }
.progress-row, .volume-row { display: flex; align-items: center; gap: 10px; margin-top: 14px; color: var(--muted); font-size: 13px; }
.progress-row input[type="range"], .volume-row input[type="range"] { flex: 1; accent-color: var(--accent); height: 28px; }
.controls { display: flex; align-items: center; justify-content: center; gap: 22px; margin-top: 12px; }
.ctl {
  background: #232329; color: var(--text); border: 1px solid #33333c;
  width: 56px; height: 56px; border-radius: 50%; font-size: 22px; cursor: pointer;
}
.ctl:active { transform: scale(.95); }
.ctl-main { width: 74px; height: 74px; font-size: 30px; background: var(--accent); color: #04150a; border: none; box-shadow: 0 6px 24px rgba(29,185,84,.4); }

.upload-box {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  border: 1.5px dashed #3a3a44; border-radius: 16px; padding: 26px 16px;
  cursor: pointer; color: var(--muted); font-weight: 600;
}
.upload-box:hover, .upload-box.dragover { border-color: var(--accent); color: var(--text); }
.upload-icon { font-size: 26px; color: var(--accent); }
.upload-progress { margin-top: 14px; }
.upload-progress .bar { height: 8px; background: #101014; border-radius: 99px; overflow: hidden; }
#uploadBar { height: 100%; width: 0%; background: var(--accent); transition: width .2s; }
.upload-text { color: var(--muted); font-size: 13px; margin-top: 6px; }

.queue-count { color: var(--muted); font-size: 14px; font-weight: 500; }
.queue { list-style: none; margin: 0; padding: 0; }
.queue li {
  display: flex; align-items: center; gap: 12px;
  padding: 12px 10px; border-radius: 12px; cursor: default;
}
.queue li + li { border-top: 1px solid #22222a; }
.queue li.playing { background: rgba(29,185,84,.1); }
.queue li.host-clickable { cursor: pointer; }
.queue .num { color: var(--muted); width: 22px; text-align: center; font-size: 14px; flex-shrink: 0; }
.queue .playing .num { color: var(--accent); }
.queue .track-meta { flex: 1; min-width: 0; }
.queue .track-name { font-weight: 600; overflow-wrap: anywhere; }
.queue .track-sub { color: var(--muted); font-size: 12.5px; margin-top: 2px; }
.queue .remove-btn { background: none; border: none; color: var(--muted); font-size: 17px; cursor: pointer; padding: 6px; flex-shrink: 0; }
.queue .remove-btn:hover { color: var(--danger); }

footer { text-align: center; color: var(--muted); font-size: 13px; padding: 18px 16px 34px; }
[hidden] { display: none !important; }
</style>
</head>
<body>

<header class="topbar">
  <div class="logo"><span class="logo-badge">E</span> E&nbsp;Speaker</div>
  <div class="tagline">every phone, one speaker</div>
</header>

<main>
  <!-- ============ HOME / JOIN ============ -->
  <section id="homeView">
    <div class="card join-card">
      <div class="listening"><span class="dot"></span><span id="listeningText">connecting…</span></div>
      <h1>Join an E Speaker Room</h1>
      <p class="sub">Enter a room code to join, or create a new room and share the code with your friends.</p>

      <div class="code-boxes" id="codeBoxes" aria-label="6 digit room code">
        <input inputmode="numeric" autocomplete="one-time-code" maxlength="1" aria-label="digit 1">
        <input inputmode="numeric" maxlength="1" aria-label="digit 2">
        <input inputmode="numeric" maxlength="1" aria-label="digit 3">
        <input inputmode="numeric" maxlength="1" aria-label="digit 4">
        <input inputmode="numeric" maxlength="1" aria-label="digit 5">
        <input inputmode="numeric" maxlength="1" aria-label="digit 6">
      </div>

      <div class="nickname-row">
        <span>You’ll join as</span>
        <strong id="nicknameText">…</strong>
        <button type="button" id="regenBtn" class="link-btn">Regenerate</button>
      </div>

      <button type="button" id="joinBtn" class="btn btn-ghost" disabled>Join room</button>
      <button type="button" id="createBtn" class="btn btn-primary">
        <span class="plus">+</span> Create new room
      </button>

      <p class="hint">Keep your phone speaker on. Everyone in the room hears the same song, at the same time.</p>
      <p class="error" id="homeError" role="alert"></p>
    </div>

    <div class="features">
      <div class="feature"><div class="feature-icon">🔊</div><h3>Sync play</h3><p>All phones play together — one big speaker made of many small ones.</p></div>
      <div class="feature"><div class="feature-icon">🔢</div><h3>6-digit code</h3><p>No sign-up. Share the code, friends join in seconds.</p></div>
      <div class="feature"><div class="feature-icon">🎵</div><h3>Your songs</h3><p>Upload MP3 / M4A songs from your phone and build the queue.</p></div>
    </div>
  </section>

  <!-- ============ ROOM ============ -->
  <section id="roomView" hidden>
    <div class="card room-head">
      <div class="room-code-label">ROOM CODE</div>
      <div class="room-code" id="roomCodeText">------</div>
      <div class="room-actions">
        <button type="button" id="copyCodeBtn" class="btn btn-small">Copy code</button>
        <button type="button" id="copyLinkBtn" class="btn btn-small">Copy invite link</button>
        <button type="button" id="leaveBtn" class="btn btn-small btn-danger">Leave</button>
      </div>
      <div class="members" id="membersList"></div>
    </div>

    <div class="card player-card">
      <div class="now-label">NOW PLAYING</div>
      <div class="now-title" id="nowTitle">No song yet — upload one below</div>
      <div class="sync-status" id="syncStatus"></div>
      <div class="buffer-status" id="bufferStatus"></div>

      <button type="button" id="enableSoundBtn" class="btn btn-primary" hidden>🔊 Tap to enable sound</button>

      <div class="progress-row">
        <span id="timeNow">0:00</span>
        <input type="range" id="seekBar" min="0" max="100" value="0" step="0.1" aria-label="seek">
        <span id="timeTotal">0:00</span>
      </div>

      <div class="controls" id="hostControls" hidden>
        <button type="button" id="prevBtn" class="ctl" aria-label="previous">⏮</button>
        <button type="button" id="playBtn" class="ctl ctl-main" aria-label="play or pause">▶</button>
        <button type="button" id="nextBtn" class="ctl" aria-label="next">⏭</button>
      </div>
      <p class="hint" id="listenerHint" hidden>The host controls playback. Just keep this page open and enjoy 🔊</p>

      <div class="volume-row">
        <span>🔈</span>
        <input type="range" id="volumeBar" min="0" max="100" value="100" aria-label="your volume">
        <span>🔊</span>
      </div>
    </div>

    <div class="card">
      <h2>Add songs</h2>
      <p class="sub">MP3, M4A, AAC, WAV, OGG, FLAC — max 50 MB per song. Anyone in the room can add.</p>
      <label class="upload-box" id="uploadBox">
        <input type="file" id="fileInput" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,.webm" multiple hidden>
        <span class="upload-icon">⬆</span>
        <span>Tap to choose songs</span>
      </label>
      <div class="upload-progress" id="uploadProgress" hidden>
        <div class="bar"><div id="uploadBar"></div></div>
        <div class="upload-text" id="uploadText"></div>
      </div>
      <p class="error" id="roomError" role="alert"></p>
    </div>

    <div class="card">
      <h2>Queue <span class="queue-count" id="queueCount"></span></h2>
      <ol class="queue" id="queueList"></ol>
      <p class="hint" id="queueEmpty">Queue is empty. Upload a song to start the party.</p>
    </div>
  </section>
</main>

<footer>E Speaker — made for listening parties 🎉</footer>

<audio id="player" preload="auto" playsinline></audio>
<script>
'use strict';
/* E Speaker client: room join/create, upload, synchronized playback. */

const $ = (id) => document.getElementById(id);
const audio = $('player');

const state = {
  ws: null,
  nickname: '',
  room: null, // {code, clientId, memberToken, isHost, members, queue, playback}
  soundEnabled: false,
  clockOffset: 0, // serverTime - clientTime (ms)
  bestRtt: Infinity,
  loadedTrackId: null,
  loadedFromBlob: false, // current src is a local object URL (smooth) vs stream
  pendingSeek: null,
  intentionalLeave: false,
  rejoinCode: null,
  seekDragging: false,
  audioStalled: false, // true while the browser is waiting for audio data
  lastHardSeekAt: 0,
  hasPlayedOnce: false,
};

/* ---------- local song cache (Blob download) ----------
 * Streaming straight from a small free-tier server stutters, especially on
 * iPhone Safari. So each song is also downloaded in the background as a Blob
 * and played from a local object URL. Streaming stays as the fallback while
 * the download is still running or if it fails. */
const trackBlobs = new Map(); // trackId -> {status, progress, url, controller, failedAt}
const prefetchQueue = [];
let prefetchRunning = false;
const MAX_CACHED_BLOBS = 4;
const MIME_BY_EXT = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac',
  webm: 'audio/webm', mp4: 'audio/mp4',
};

/* ---------- nickname ---------- */
const ADJ = ['fantastic','happy','electric','midnight','golden','cosmic','velvet','thunder','silent','crimson','lucky','wild','neon','royal','swift','mellow'];
const ANIMAL = ['cobra','tiger','panda','falcon','wolf','lion','eagle','fox','bear','hawk','viper','lynx','otter','raven','shark','koala'];
function randomNickname() {
  const a = ADJ[Math.floor(Math.random() * ADJ.length)];
  const b = ANIMAL[Math.floor(Math.random() * ANIMAL.length)];
  return \`\${a}-\${b}\`;
}
function setNickname(name) {
  state.nickname = name;
  $('nicknameText').textContent = name;
}
setNickname(randomNickname());
$('regenBtn').addEventListener('click', () => setNickname(randomNickname()));

/* ---------- code boxes ---------- */
const codeInputs = [...document.querySelectorAll('#codeBoxes input')];
function codeValue() { return codeInputs.map((i) => i.value).join(''); }
function refreshJoinBtn() { $('joinBtn').disabled = codeValue().length !== 6; }
codeInputs.forEach((input, idx) => {
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\\D/g, '').slice(-1);
    if (input.value && idx < 5) codeInputs[idx + 1].focus();
    refreshJoinBtn();
    if (codeValue().length === 6) $('joinBtn').focus();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !input.value && idx > 0) codeInputs[idx - 1].focus();
    if (e.key === 'Enter' && codeValue().length === 6) joinRoom(codeValue());
  });
  input.addEventListener('paste', (e) => {
    e.preventDefault();
    const digits = (e.clipboardData.getData('text') || '').replace(/\\D/g, '').slice(0, 6);
    digits.split('').forEach((d, i) => { codeInputs[i].value = d; });
    refreshJoinBtn();
    if (digits.length === 6) joinRoom(digits);
  });
});
// Invite link: /?room=123456 prefills the boxes.
const inviteCode = new URLSearchParams(location.search).get('room');
if (inviteCode && /^\\d{6}$/.test(inviteCode)) {
  inviteCode.split('').forEach((d, i) => { codeInputs[i].value = d; });
  refreshJoinBtn();
}

/* ---------- websocket ---------- */
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(\`\${proto}//\${location.host}\`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    startClockSync();
    if (state.rejoinCode) {
      const code = state.rejoinCode;
      state.rejoinCode = null;
      send({ type: 'join_room', code, nickname: state.nickname });
    }
  });
  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleMessage(msg);
  });
  ws.addEventListener('close', () => {
    if (state.intentionalLeave) { state.intentionalLeave = false; return; }
    if (state.room) {
      state.rejoinCode = state.room.code;
      setSyncStatus('Reconnecting…', true);
    } else {
      $('listeningText').textContent = 'reconnecting…';
    }
    setTimeout(connect, 1500);
  });
}
function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
    return true;
  }
  showError('Connection lost — reconnecting, try again in a second.');
  return false;
}

/* ---------- clock sync (ping/pong) ---------- */
function ping() { 
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'ping', t0: Date.now() }));
  }
}
let pingTimer = null;
function startClockSync() {
  state.bestRtt = Infinity;
  let burst = 0;
  const burstTimer = setInterval(() => {
    ping();
    if (++burst >= 6) clearInterval(burstTimer);
  }, 350);
  clearInterval(pingTimer);
  pingTimer = setInterval(ping, 5000);
}
function serverNow() { return Date.now() + state.clockOffset; }

/* ---------- messages ---------- */
function handleMessage(msg) {
  switch (msg.type) {
    case 'stats': {
      const n = msg.listening;
      $('listeningText').textContent =
        n === 0 ? 'be the first to start a room' :
        n === 1 ? '1 person listening now' :
        \`\${n} people listening now\`;
      break;
    }
    case 'pong': {
      const t1 = Date.now();
      const rtt = t1 - msg.t0;
      if (rtt < state.bestRtt) {
        state.bestRtt = rtt;
        state.clockOffset = msg.serverTime - (msg.t0 + t1) / 2;
      }
      break;
    }
    case 'room_joined': {
      state.room = {
        code: msg.code,
        clientId: msg.clientId,
        memberToken: msg.memberToken,
        isHost: msg.isHost,
        members: msg.members,
        queue: msg.queue,
        playback: msg.playback,
      };
      state.loadedTrackId = null;
      state.loadedFromBlob = false;
      showRoom();
      pruneBlobCache();
      renderMembers(); renderQueue(); applyPlayback(true);
      prefetchCurrentAndNext();
      history.replaceState(null, '', \`/?room=\${msg.code}\`);
      break;
    }
    case 'members':
      if (state.room) { state.room.members = msg.members; renderMembers(); updateHostUI(); }
      break;
    case 'host_changed':
      if (state.room) { state.room.isHost = true; updateHostUI(); renderQueue(); }
      break;
    case 'queue':
      if (state.room) {
        state.room.queue = msg.queue;
        pruneBlobCache();
        renderQueue(); applyPlayback(false);
        prefetchCurrentAndNext();
      }
      break;
    case 'playback':
      if (state.room) { state.room.playback = msg.playback; applyPlayback(true); }
      break;
    case 'left_room':
      resetToHome();
      break;
    case 'error':
      showError(msg.message || 'Something went wrong.');
      break;
  }
}

function showError(text) {
  const el = state.room ? $('roomError') : $('homeError');
  el.textContent = text;
  setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 5000);
}

/* ---------- home actions ---------- */
function joinRoom(code) {
  $('homeError').textContent = '';
  send({ type: 'join_room', code, nickname: state.nickname });
}
$('joinBtn').addEventListener('click', () => joinRoom(codeValue()));
$('createBtn').addEventListener('click', () => {
  $('homeError').textContent = '';
  state.soundEnabled = true; // creating is a user gesture; host can play
  send({ type: 'create_room', nickname: state.nickname });
});
$('leaveBtn').addEventListener('click', () => {
  send({ type: 'leave_room' });
  resetToHome();
});

function showRoom() {
  $('homeView').hidden = true;
  $('roomView').hidden = false;
  $('roomCodeText').textContent = state.room.code;
  updateHostUI();
  updateEnableSoundBtn();
}
function resetToHome() {
  state.room = null;
  state.loadedTrackId = null;
  state.loadedFromBlob = false;
  state.soundEnabled = false;
  setBufferStatus('');
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  clearBlobCache();
  $('roomView').hidden = true;
  $('homeView').hidden = false;
  history.replaceState(null, '', '/');
}
function updateHostUI() {
  if (!state.room) return;
  const isHost = state.room.isHost;
  $('hostControls').hidden = !isHost;
  $('listenerHint').hidden = isHost;
  $('seekBar').disabled = !isHost;
  updateEnableSoundBtn();
}
function updateEnableSoundBtn() {
  $('enableSoundBtn').hidden = state.soundEnabled || !state.room;
}

/* ---------- copy ---------- */
async function copyText(text, btn) {
  const original = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied ✓';
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand('copy'); ta.remove();
    btn.textContent = 'Copied ✓';
  }
  setTimeout(() => { btn.textContent = original; }, 1600);
}
$('copyCodeBtn').addEventListener('click', (e) => copyText(state.room.code, e.target));
$('copyLinkBtn').addEventListener('click', (e) =>
  copyText(\`\${location.origin}/?room=\${state.room.code}\`, e.target));

/* ---------- members & queue rendering (textContent = no HTML injection) ---------- */
function renderMembers() {
  const list = $('membersList');
  list.textContent = '';
  for (const m of state.room.members) {
    const chip = document.createElement('span');
    chip.className = 'member-chip' + (m.id === state.room.clientId ? ' me' : '');
    chip.textContent = m.nickname + (m.id === state.room.clientId ? ' (you)' : '');
    if (m.isHost) {
      const tag = document.createElement('span');
      tag.className = 'host-tag';
      tag.textContent = ' · host';
      chip.appendChild(tag);
    }
    list.appendChild(chip);
  }
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return \`\${Math.round(bytes / 1024)} KB\`;
  return \`\${(bytes / (1024 * 1024)).toFixed(1)} MB\`;
}

function renderQueue() {
  const list = $('queueList');
  list.textContent = '';
  const { queue, playback, isHost } = state.room;
  $('queueCount').textContent = queue.length ? \`(\${queue.length})\` : '';
  $('queueEmpty').hidden = queue.length > 0;

  queue.forEach((track, idx) => {
    const li = document.createElement('li');
    const isCurrent = playback.trackId === track.id;
    if (isCurrent) li.className = 'playing';
    if (isHost) li.classList.add('host-clickable');

    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = isCurrent && playback.status === 'playing' ? '♪' : String(idx + 1);

    const meta = document.createElement('div');
    meta.className = 'track-meta';
    const name = document.createElement('div');
    name.className = 'track-name';
    name.textContent = track.name.replace(/\\.[a-z0-9]+$/i, '');
    const sub = document.createElement('div');
    sub.className = 'track-sub';
    let subText = \`\${formatSize(track.size)} · added by \${track.uploadedBy}\`;
    const blobEntry = trackBlobs.get(track.id);
    if (blobEntry && blobEntry.status === 'ready') subText += ' · ✓ on this phone';
    else if (blobEntry && blobEntry.status === 'loading') {
      subText += blobEntry.progress === null
        ? ' · ⬇ loading…'
        : \` · ⬇ \${Math.round(blobEntry.progress * 100)}%\`;
    }
    sub.textContent = subText;
    meta.append(name, sub);
    li.append(num, meta);

    if (isHost) {
      li.title = 'Tap to play this song';
      li.addEventListener('click', () => {
        state.soundEnabled = true;
        updateEnableSoundBtn();
        send({ type: 'control', action: 'select', trackId: track.id });
      });
      const remove = document.createElement('button');
      remove.className = 'remove-btn';
      remove.textContent = '✕';
      remove.title = 'Remove from queue';
      remove.addEventListener('click', (e) => {
        e.stopPropagation();
        send({ type: 'remove_track', trackId: track.id });
      });
      li.appendChild(remove);
    }
    list.appendChild(li);
  });
}

/* ---------- synchronized playback ---------- */
function expectedPosition() {
  const p = state.room.playback;
  if (p.status !== 'playing') return p.position;
  return p.position + (serverNow() - p.updatedAt) / 1000;
}
function currentTrack() {
  if (!state.room) return null;
  return state.room.queue.find((t) => t.id === state.room.playback.trackId) || null;
}
function setSyncStatus(text, warn) {
  const el = $('syncStatus');
  el.textContent = text;
  el.classList.toggle('warn', !!warn);
}
function setBufferStatus(text, ready) {
  const el = $('bufferStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('ready', !!ready);
}
function updateBufferStatus() {
  const track = currentTrack();
  if (!track) { setBufferStatus(''); return; }
  const entry = trackBlobs.get(track.id);
  if (!entry) { setBufferStatus(''); return; }
  if (entry.status === 'ready') {
    setBufferStatus('✓ Song is on this phone — smooth play ready', true);
  } else if (entry.status === 'loading') {
    setBufferStatus(entry.progress === null
      ? '⬇ Loading song onto this phone…'
      : \`⬇ Loading song… \${Math.round(entry.progress * 100)}% — wait for ✓ for smooth play\`);
  } else {
    setBufferStatus('Streaming the song (download failed) — may buffer on slow networks');
  }
}

/* Download the current song (then the next one) in the background so playback
 * is local. One at a time so downloads don't fight the playing stream. */
function prefetchCurrentAndNext() {
  if (!state.room) return;
  const { queue, playback } = state.room;
  const idx = queue.findIndex((t) => t.id === playback.trackId);
  const candidates = idx >= 0 ? [queue[idx], queue[idx + 1]] : [queue[0]];
  candidates.forEach((track, i) => { if (track) ensurePrefetch(track, i === 0); });
  updateBufferStatus();
}
function ensurePrefetch(track, front) {
  const entry = trackBlobs.get(track.id);
  if (entry) {
    if (entry.status === 'ready' || entry.status === 'loading') return;
    if (Date.now() - entry.failedAt < 15000) return; // don't hammer a failing download
  }
  if (prefetchQueue.some((t) => t.id === track.id)) return;
  if (front) prefetchQueue.unshift(track); else prefetchQueue.push(track);
  runPrefetchQueue();
}
async function runPrefetchQueue() {
  if (prefetchRunning) return;
  prefetchRunning = true;
  while (prefetchQueue.length) {
    const track = prefetchQueue.shift();
    if (!state.room || !state.room.queue.some((t) => t.id === track.id)) continue;
    await downloadTrackBlob(track);
  }
  prefetchRunning = false;
}
async function downloadTrackBlob(track) {
  const entry = {
    status: 'loading', progress: 0, url: null, failedAt: 0,
    controller: typeof AbortController !== 'undefined' ? new AbortController() : null,
  };
  trackBlobs.set(track.id, entry);
  updateBufferStatus();
  if (state.room) renderQueue();
  try {
    const res = await fetch(track.url, entry.controller ? { signal: entry.controller.signal } : {});
    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
    const total = Number(res.headers.get('content-length')) || track.size || 0;
    const type = res.headers.get('content-type') ||
      MIME_BY_EXT[(track.name.split('.').pop() || '').toLowerCase()] || 'audio/mpeg';
    let blob;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      let lastPct = -1;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        entry.progress = total ? Math.min(received / total, 1) : null;
        const pct = entry.progress === null ? -1 : Math.round(entry.progress * 100);
        if (pct !== lastPct) { lastPct = pct; updateBufferStatus(); }
      }
      blob = new Blob(chunks, { type });
    } else {
      blob = await res.blob();
    }
    if (trackBlobs.get(track.id) !== entry) return; // pruned/left while downloading
    entry.status = 'ready';
    entry.progress = 1;
    entry.url = URL.createObjectURL(blob);
    entry.controller = null;
  } catch (err) {
    if (trackBlobs.get(track.id) !== entry) return; // aborted by prune/leave
    entry.status = 'failed';
    entry.progress = null;
    entry.failedAt = Date.now();
    entry.controller = null;
  }
  updateBufferStatus();
  if (state.room) renderQueue();
  maybeSwapToBlob(track.id);
  pruneBlobCache();
}
/* The uploader already has the file — keep it locally, no download needed. */
function seedBlobFromFile(trackId, file) {
  const existing = trackBlobs.get(trackId);
  if (existing && existing.status === 'ready') return;
  if (existing && existing.controller) existing.controller.abort();
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const type = file.type || MIME_BY_EXT[ext] || 'audio/mpeg';
  const blob = file.type ? file : new Blob([file], { type });
  trackBlobs.set(trackId, {
    status: 'ready', progress: 1, url: URL.createObjectURL(blob),
    controller: null, failedAt: 0,
  });
  updateBufferStatus();
  if (state.room) renderQueue();
  maybeSwapToBlob(trackId);
  pruneBlobCache();
}
function swapToBlob(trackId) {
  const entry = trackBlobs.get(trackId);
  if (!entry || entry.status !== 'ready' || !entry.url) return;
  state.pendingSeek = expectedPosition();
  state.loadedFromBlob = true;
  state.audioStalled = false;
  audio.src = entry.url;
  audio.load();
  // loadedmetadata applies pendingSeek; canplay resumes if the room is playing.
}
function maybeSwapToBlob(trackId) {
  const track = currentTrack();
  if (!track || track.id !== trackId) return;
  if (state.loadedTrackId !== trackId || state.loadedFromBlob) return;
  const p = state.room.playback;
  // Swap when paused, buffering, or clearly behind. If the stream is playing
  // smoothly there is no need to interrupt it.
  const behind = Math.abs(expectedPosition() - audio.currentTime) > 0.9;
  if (p.status !== 'playing' || audio.paused || state.audioStalled ||
      audio.readyState < 3 || behind) {
    swapToBlob(trackId);
  }
}
function deleteBlobEntry(trackId) {
  const entry = trackBlobs.get(trackId);
  if (!entry) return;
  if (entry.controller) entry.controller.abort();
  if (entry.url) URL.revokeObjectURL(entry.url);
  trackBlobs.delete(trackId);
}
function pruneBlobCache() {
  if (!state.room) return;
  const queueIds = new Set(state.room.queue.map((t) => t.id));
  for (const trackId of [...trackBlobs.keys()]) {
    if (queueIds.has(trackId)) continue;
    // Never revoke the blob that is loaded right now; a following playback
    // message switches the source, then prune runs again from applyPlayback.
    if (trackId === state.loadedTrackId && state.loadedFromBlob) continue;
    deleteBlobEntry(trackId);
  }
  // Cap memory: keep current + next, evict oldest others.
  const { queue, playback } = state.room;
  const idx = queue.findIndex((t) => t.id === playback.trackId);
  const keep = new Set([queue[idx] && queue[idx].id, queue[idx + 1] && queue[idx + 1].id]);
  while (trackBlobs.size > MAX_CACHED_BLOBS) {
    const evictId = [...trackBlobs.keys()].find((id) =>
      !keep.has(id) && !(id === state.loadedTrackId && state.loadedFromBlob));
    if (!evictId) break;
    deleteBlobEntry(evictId);
  }
}
function clearBlobCache() {
  prefetchQueue.length = 0;
  for (const trackId of [...trackBlobs.keys()]) deleteBlobEntry(trackId);
}

/* Hard-seek to the room position, but never in a tight loop: while the audio
 * is buffering, currentTime stalls while the expected position advances, and
 * seeking into unbuffered data just restarts buffering — that loop is what
 * made songs stutter. Cooldown + stall/readyState guards break it. */
function maybeHardSeek(threshold) {
  if (!state.room || audio.seeking) return false;
  const playing = state.room.playback.status === 'playing';
  if (audio.readyState < (playing ? 2 : 1)) return false;
  if (playing && state.audioStalled) return false;
  const expected = expectedPosition();
  if (Math.abs(expected - audio.currentTime) <= threshold) return false;
  const now = Date.now();
  if (now - state.lastHardSeekAt < 3000) return false;
  state.lastHardSeekAt = now;
  audio.currentTime = Math.max(0, expected);
  return true;
}

function applyPlayback(hardSync) {
  if (!state.room) return;
  const track = currentTrack();
  const p = state.room.playback;
  $('playBtn').textContent = p.status === 'playing' ? '⏸' : '▶';
  renderQueue();

  if (!track) {
    $('nowTitle').textContent = state.room.queue.length
      ? 'Pick a song from the queue'
      : 'No song yet — upload one below';
    setSyncStatus('');
    setBufferStatus('');
    audio.pause();
    state.loadedTrackId = null;
    state.loadedFromBlob = false;
    pruneBlobCache();
    prefetchCurrentAndNext();
    return;
  }
  $('nowTitle').textContent = track.name.replace(/\\.[a-z0-9]+$/i, '');
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.name, artist: 'E Speaker room ' + state.room.code,
    });
  }

  if (state.loadedTrackId !== track.id) {
    state.loadedTrackId = track.id;
    state.pendingSeek = expectedPosition();
    state.audioStalled = false;
    const entry = trackBlobs.get(track.id);
    if (entry && entry.status === 'ready' && entry.url) {
      state.loadedFromBlob = true;
      audio.src = entry.url;
    } else {
      // Not downloaded yet: stream now (host play must still work), the
      // background download swaps us to the local copy when it lands.
      state.loadedFromBlob = false;
      audio.src = track.url;
    }
    audio.load();
    pruneBlobCache();
  } else {
    maybeSwapToBlob(track.id);
    if (hardSync) maybeHardSeek(p.status === 'playing' ? 0.9 : 0.35);
  }
  prefetchCurrentAndNext();

  if (p.status === 'playing') {
    if (state.soundEnabled) tryPlay();
    else setSyncStatus('Song is playing — tap “enable sound” to hear it', true);
  } else {
    audio.pause();
    audio.playbackRate = 1;
    setSyncStatus(state.soundEnabled ? 'Paused by host' : '');
    maybeHardSeek(0.35);
  }
  updateBufferStatus();
  updateEnableSoundBtn();
}

function tryPlay() {
  const promise = audio.play();
  if (promise) {
    promise.catch(() => {
      if (state.hasPlayedOnce) {
        // Already unlocked once (e.g. source swapped to the local copy):
        // keep sound enabled, the next tap/canplay will resume.
        setSyncStatus('Tap play / enable sound to resume', true);
        return;
      }
      // Autoplay policy: needs a tap.
      state.soundEnabled = false;
      updateEnableSoundBtn();
      setSyncStatus('Tap “enable sound” to hear the song', true);
    });
  }
}

audio.addEventListener('loadedmetadata', () => {
  if (state.pendingSeek !== null) {
    audio.currentTime = Math.max(0, Math.min(state.pendingSeek, audio.duration || state.pendingSeek));
    state.pendingSeek = null;
  }
  if (state.room && state.room.playback.status === 'playing' && state.soundEnabled) tryPlay();
});
audio.addEventListener('canplay', () => {
  if (!state.room || state.room.playback.status !== 'playing' || !state.soundEnabled) return;
  maybeHardSeek(0.9);
  tryPlay();
});
audio.addEventListener('playing', () => {
  state.audioStalled = false;
  state.hasPlayedOnce = true;
});
['waiting', 'stalled'].forEach((ev) => audio.addEventListener(ev, () => {
  state.audioStalled = true;
  if (!state.room || state.room.playback.status !== 'playing') return;
  // Buffering: if the local copy is ready, jump to it instead of waiting
  // on the stream. Drift correction stays off until 'playing' fires.
  const track = currentTrack();
  if (track) maybeSwapToBlob(track.id);
  if (state.loadedFromBlob) setSyncStatus('Loading song from this phone…', true);
  else setSyncStatus('Buffering… song is still loading', true);
}));
audio.addEventListener('ended', () => {
  if (state.room && state.room.isHost) send({ type: 'control', action: 'next' });
});

$('enableSoundBtn').addEventListener('click', () => {
  state.soundEnabled = true;
  updateEnableSoundBtn();
  if (state.room) {
    if (audio.src && state.room.playback.status === 'playing') {
      const track = currentTrack();
      if (track) maybeSwapToBlob(track.id);
      // Align only if we actually have data; seeking into an unbuffered
      // stream is what caused the stutter loop.
      if (!state.loadedFromBlob && audio.readyState >= 3 && !state.audioStalled) {
        audio.currentTime = Math.max(0, expectedPosition());
      }
      tryPlay();
    } else if (!audio.src) {
      // Unlock audio on iOS even before a track exists.
      audio.play().catch(() => {});
      audio.pause();
    }
    applyPlayback(true);
  }
});

/* Drift correction: big drift -> rare seek, small drift -> gentle rate nudge.
 * Completely off while buffering (waiting/stalled or readyState < 3): the
 * expected position keeps advancing while currentTime is frozen, and seeking
 * then only restarts buffering — the old 0.35s/1s loop stuttered badly. */
setInterval(() => {
  if (!state.room || !state.soundEnabled) return;
  const p = state.room.playback;
  if (p.status !== 'playing' || audio.paused || audio.ended) return;
  if (state.audioStalled || audio.readyState < 3 || audio.seeking) {
    audio.playbackRate = 1;
    return;
  }
  const diff = expectedPosition() - audio.currentTime; // >0 = we are behind
  if (Math.abs(diff) > 0.9) {
    if (maybeHardSeek(0.9)) {
      audio.playbackRate = 1;
      setSyncStatus('Re-syncing…', true);
    } else {
      // Seek cooldown: catch up gently instead of seeking again.
      audio.playbackRate = 1 + Math.max(-0.04, Math.min(0.04, diff * 0.08));
    }
  } else if (Math.abs(diff) > 0.06) {
    audio.playbackRate = 1 + Math.max(-0.04, Math.min(0.04, diff * 0.08));
    setSyncStatus(\`Syncing… (\${Math.round(diff * 1000)} ms)\`, true);
  } else {
    audio.playbackRate = 1;
    setSyncStatus('● Synced with the room');
  }
}, 1000);

/* ---------- player UI ---------- */
function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return \`\${m}:\${String(s).padStart(2, '0')}\`;
}
setInterval(() => {
  if (!state.room) return;
  const duration = audio.duration || 0;
  $('timeNow').textContent = fmtTime(audio.currentTime);
  $('timeTotal').textContent = fmtTime(duration);
  if (!state.seekDragging && duration > 0) {
    $('seekBar').value = String((audio.currentTime / duration) * 100);
  }
}, 500);

const seekBar = $('seekBar');
seekBar.addEventListener('pointerdown', () => { state.seekDragging = true; });
seekBar.addEventListener('pointerup', () => { state.seekDragging = false; });
seekBar.addEventListener('change', () => {
  if (!state.room || !state.room.isHost || !audio.duration) return;
  const position = (Number(seekBar.value) / 100) * audio.duration;
  send({ type: 'control', action: 'seek', position });
});
$('volumeBar').addEventListener('input', (e) => {
  audio.volume = Number(e.target.value) / 100;
});

$('playBtn').addEventListener('click', () => {
  if (!state.room) return;
  state.soundEnabled = true;
  updateEnableSoundBtn();
  if (state.room.playback.status === 'playing') {
    send({ type: 'control', action: 'pause' });
  } else {
    // Play inside the tap gesture so iOS allows sound, then tell the room.
    if (audio.src) tryPlay();
    send({ type: 'control', action: 'play', position: audio.currentTime || 0 });
  }
});
$('nextBtn').addEventListener('click', () => send({ type: 'control', action: 'next' }));
$('prevBtn').addEventListener('click', () => send({ type: 'control', action: 'prev' }));

/* ---------- upload (one request per file, with progress) ---------- */
const AUDIO_EXT = /\\.(mp3|m4a|aac|wav|ogg|opus|flac|webm|mp4)$/i;
const MAX_BYTES = 50 * 1024 * 1024;

function uploadOne(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = \`/api/rooms/\${state.room.code}/upload?name=\${encodeURIComponent(file.name)}\`;
    xhr.open('POST', url);
    xhr.setRequestHeader('x-member-token', state.room.memberToken);
    if (file.type) xhr.setRequestHeader('Content-Type', file.type);
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) onProgress(e.loaded);
    });
    xhr.addEventListener('load', () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || \`Upload failed (\${xhr.status})\`));
    });
    xhr.addEventListener('error', () => reject(new Error('Upload failed — check your connection.')));
    xhr.send(file);
  });
}

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length || !state.room) return;
  const valid = [];
  for (const file of files) {
    if (!AUDIO_EXT.test(file.name)) {
      showError(\`“\${file.name}” is not an audio file, skipped.\`);
    } else if (file.size > MAX_BYTES) {
      showError(\`“\${file.name}” is over 50 MB, skipped.\`);
    } else {
      valid.push(file);
    }
  }
  if (!valid.length) return;

  const totalBytes = valid.reduce((sum, f) => sum + f.size, 0);
  let doneBytes = 0;
  $('uploadProgress').hidden = false;

  for (const file of valid) {
    $('uploadText').textContent = \`Uploading \${file.name}…\`;
    try {
      const data = await uploadOne(file, (loaded) => {
        const pct = Math.round(((doneBytes + loaded) / totalBytes) * 100);
        $('uploadBar').style.width = pct + '%';
        $('uploadText').textContent = \`Uploading \${file.name}… \${pct}%\`;
      });
      // We already have this file on the phone: play it locally, no download.
      if (data && data.track && data.track.id) seedBlobFromFile(data.track.id, file);
    } catch (err) {
      showError(err.message);
    }
    doneBytes += file.size;
    $('uploadBar').style.width = Math.round((doneBytes / totalBytes) * 100) + '%';
  }
  $('uploadText').textContent = 'Done ✓ Songs are in the queue.';
  setTimeout(() => { $('uploadProgress').hidden = true; $('uploadBar').style.width = '0%'; }, 2000);
}

$('fileInput').addEventListener('change', (e) => {
  uploadFiles(e.target.files);
  e.target.value = '';
});
const uploadBox = $('uploadBox');
['dragover', 'dragenter'].forEach((ev) =>
  uploadBox.addEventListener(ev, (e) => { e.preventDefault(); uploadBox.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((ev) =>
  uploadBox.addEventListener(ev, (e) => { e.preventDefault(); uploadBox.classList.remove('dragover'); }));
uploadBox.addEventListener('drop', (e) => uploadFiles(e.dataTransfer.files));

connect();
</script>
</body>
</html>
`;

/** code -> room */
const rooms = new Map();
/** every connected socket (lobby + rooms), for the listening counter */
const sockets = new Set();

function randomId(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

function makeRoomCode() {
  for (let i = 0; i < 100; i++) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (!rooms.has(code)) return code;
  }
  return null;
}

function cleanNickname(raw) {
  const name = String(raw || '')
    .replace(/[<>&"'`\\]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 24);
  return name || 'listener-' + crypto.randomInt(100, 1000);
}

function cleanTrackName(raw) {
  let name = path.basename(String(raw || 'track'));
  name = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '').trim();
  if (!name) name = 'track';
  return name.slice(0, 120);
}

function publicMembers(room) {
  return [...room.members.values()].map((m) => ({
    id: m.id,
    nickname: m.nickname,
    isHost: m.id === room.hostId,
  }));
}

function publicQueue(room) {
  return room.queue.map((t) => ({
    id: t.id,
    name: t.name,
    size: t.size,
    uploadedBy: t.uploadedBy,
    url: `/audio/${room.code}/${t.id}`,
  }));
}

function publicPlayback(room) {
  return { ...room.playback };
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj) {
  const data = JSON.stringify(obj);
  for (const member of room.members.values()) {
    if (member.ws.readyState === member.ws.OPEN) member.ws.send(data);
  }
}

function totalListening() {
  let n = 0;
  for (const room of rooms.values()) n += room.members.size;
  return n;
}

function broadcastStats() {
  const data = JSON.stringify({
    type: 'stats',
    listening: totalListening(),
    rooms: rooms.size,
    serverTime: Date.now(),
  });
  for (const ws of sockets) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

function deleteRoom(room) {
  for (const track of room.queue) {
    fs.unlink(track.filePath, () => {});
  }
  rooms.delete(room.code);
  broadcastStats();
}

function scheduleRoomCleanup(room) {
  clearTimeout(room.cleanupTimer);
  room.cleanupTimer = setTimeout(() => {
    if (room.members.size === 0) deleteRoom(room);
  }, EMPTY_ROOM_GRACE_MS);
  if (room.cleanupTimer.unref) room.cleanupTimer.unref();
}

function createRoom() {
  const code = makeRoomCode();
  if (!code) return null;
  const room = {
    code,
    hostId: null,
    members: new Map(), // clientId -> {id, nickname, ws, token, joinedAt}
    queue: [],
    playback: {
      trackId: null,
      status: 'paused', // 'playing' | 'paused'
      position: 0, // seconds, valid at updatedAt
      updatedAt: Date.now(), // server clock (ms)
    },
    cleanupTimer: null,
    createdAt: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function currentPosition(room) {
  const p = room.playback;
  if (p.status !== 'playing') return p.position;
  return p.position + (Date.now() - p.updatedAt) / 1000;
}

function setPlayback(room, patch) {
  room.playback = { ...room.playback, ...patch, updatedAt: Date.now() };
  broadcast(room, { type: 'playback', playback: publicPlayback(room) });
}

function joinRoom(ws, room, nickname) {
  clearTimeout(room.cleanupTimer);
  const member = {
    id: randomId(6),
    nickname: cleanNickname(nickname),
    ws,
    token: randomId(16),
    joinedAt: Date.now(),
  };
  room.members.set(member.id, member);
  if (!room.hostId || room.members.size === 1) room.hostId = member.id;
  ws._roomCode = room.code;
  ws._clientId = member.id;

  send(ws, {
    type: 'room_joined',
    code: room.code,
    clientId: member.id,
    memberToken: member.token,
    isHost: room.hostId === member.id,
    members: publicMembers(room),
    queue: publicQueue(room),
    playback: publicPlayback(room),
    serverTime: Date.now(),
  });
  broadcast(room, { type: 'members', members: publicMembers(room) });
  broadcastStats();
  return member;
}

function leaveRoom(ws) {
  const room = rooms.get(ws._roomCode);
  ws._roomCode = null;
  const clientId = ws._clientId;
  ws._clientId = null;
  if (!room || !clientId) return;
  room.members.delete(clientId);

  if (room.members.size === 0) {
    // Pause so a later rejoin doesn't land mid-song at a wild position.
    room.playback = {
      ...room.playback,
      status: 'paused',
      position: currentPosition(room),
      updatedAt: Date.now(),
    };
    room.hostId = null;
    scheduleRoomCleanup(room);
  } else if (room.hostId === clientId) {
    // Promote the longest-present member to host.
    const next = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
    room.hostId = next.id;
    send(next.ws, { type: 'host_changed', isHost: true });
  }
  broadcast(room, { type: 'members', members: publicMembers(room) });
  broadcastStats();
}

function handleControl(ws, room, member, msg) {
  if (room.hostId !== member.id) {
    return send(ws, { type: 'error', message: 'Only the host can control playback.' });
  }
  const action = msg.action;
  const queue = room.queue;
  if (queue.length === 0) return;

  const indexOf = (id) => queue.findIndex((t) => t.id === id);
  const currentIdx = indexOf(room.playback.trackId);

  switch (action) {
    case 'play': {
      const trackId = room.playback.trackId || queue[0].id;
      const position =
        typeof msg.position === 'number' && Number.isFinite(msg.position)
          ? Math.max(0, msg.position)
          : room.playback.trackId
            ? currentPosition(room)
            : 0;
      setPlayback(room, { trackId, status: 'playing', position });
      break;
    }
    case 'pause':
      setPlayback(room, { status: 'paused', position: currentPosition(room) });
      break;
    case 'seek': {
      if (typeof msg.position !== 'number' || !Number.isFinite(msg.position)) return;
      setPlayback(room, {
        position: Math.max(0, msg.position),
        status: room.playback.status,
      });
      break;
    }
    case 'select': {
      if (indexOf(msg.trackId) === -1) return;
      setPlayback(room, { trackId: msg.trackId, status: 'playing', position: 0 });
      break;
    }
    case 'next':
    case 'prev': {
      if (currentIdx === -1) {
        setPlayback(room, { trackId: queue[0].id, status: 'playing', position: 0 });
        break;
      }
      const delta = action === 'next' ? 1 : -1;
      const nextIdx = currentIdx + delta;
      if (nextIdx >= queue.length) {
        // End of queue: stop on the last track.
        setPlayback(room, { status: 'paused', position: 0 });
      } else if (nextIdx < 0) {
        setPlayback(room, { trackId: queue[0].id, status: 'playing', position: 0 });
      } else {
        setPlayback(room, { trackId: queue[nextIdx].id, status: 'playing', position: 0 });
      }
      break;
    }
    default:
      send(ws, { type: 'error', message: 'Unknown control action.' });
  }
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return send(ws, { type: 'error', message: 'Bad message.' });
  }
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'ping') {
    return send(ws, { type: 'pong', t0: msg.t0, serverTime: Date.now() });
  }

  if (msg.type === 'create_room') {
    if (ws._roomCode) leaveRoom(ws);
    if (rooms.size >= MAX_ROOMS) {
      return send(ws, { type: 'error', message: 'Server is full, try again later.' });
    }
    const room = createRoom();
    if (!room) return send(ws, { type: 'error', message: 'Could not create a room.' });
    joinRoom(ws, room, msg.nickname);
    return;
  }

  if (msg.type === 'join_room') {
    const code = String(msg.code || '');
    if (!/^\d{6}$/.test(code)) {
      return send(ws, { type: 'error', message: 'Room code must be 6 digits.' });
    }
    const room = rooms.get(code);
    if (!room) {
      return send(ws, { type: 'error', message: 'Room not found. Check the code.' });
    }
    if (room.members.size >= MAX_MEMBERS_PER_ROOM) {
      return send(ws, { type: 'error', message: 'That room is full.' });
    }
    if (ws._roomCode) leaveRoom(ws);
    joinRoom(ws, room, msg.nickname);
    return;
  }

  // Everything below needs a room membership.
  const room = rooms.get(ws._roomCode);
  const member = room && room.members.get(ws._clientId);
  if (!room || !member) {
    return send(ws, { type: 'error', message: 'Join a room first.' });
  }

  if (msg.type === 'control') return handleControl(ws, room, member, msg);

  if (msg.type === 'remove_track') {
    if (room.hostId !== member.id) {
      return send(ws, { type: 'error', message: 'Only the host can remove tracks.' });
    }
    const idx = room.queue.findIndex((t) => t.id === msg.trackId);
    if (idx === -1) return;
    const [removed] = room.queue.splice(idx, 1);
    fs.unlink(removed.filePath, () => {});
    broadcast(room, { type: 'queue', queue: publicQueue(room) });
    if (room.playback.trackId === removed.id) {
      const next = room.queue[idx] || room.queue[0] || null;
      setPlayback(room, {
        trackId: next ? next.id : null,
        status: 'paused',
        position: 0,
      });
    }
    return;
  }

  if (msg.type === 'leave_room') {
    leaveRoom(ws);
    send(ws, { type: 'left_room' });
  }
}

/* ---------------- HTTP ---------------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function handleUpload(req, res, code, url) {
  const room = rooms.get(code);
  if (!room) return sendJson(res, 404, { error: 'Room not found.' });

  const token = req.headers['x-member-token'];
  const member = [...room.members.values()].find((m) => m.token === token);
  if (!member) return sendJson(res, 403, { error: 'Join the room before uploading.' });
  if (room.queue.length >= MAX_TRACKS_PER_ROOM) {
    return sendJson(res, 400, { error: 'Queue is full.' });
  }

  const rawName = url.searchParams.get('name') || 'track.mp3';
  const ext = path.extname(rawName).toLowerCase();
  if (!AUDIO_TYPES[ext]) {
    return sendJson(res, 400, {
      error: 'Only audio files: mp3, m4a, aac, wav, ogg, opus, flac, webm.',
    });
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (
    contentType &&
    !contentType.startsWith('audio/') &&
    contentType !== 'application/octet-stream' &&
    contentType !== 'video/mp4' // some phones label .m4a like this
  ) {
    return sendJson(res, 400, { error: 'That does not look like an audio file.' });
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    return sendJson(res, 413, { error: 'File too big. Max 50 MB per song.' });
  }

  const trackId = randomId(8);
  const filePath = path.join(UPLOAD_DIR, `${code}-${trackId}${ext}`);
  const out = fs.createWriteStream(filePath);
  let received = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > MAX_UPLOAD_BYTES && !aborted) {
      aborted = true;
      out.destroy();
      fs.unlink(filePath, () => {});
      sendJson(res, 413, { error: 'File too big. Max 50 MB per song.' });
      req.destroy();
    }
  });
  req.pipe(out);

  out.on('finish', () => {
    if (aborted) return;
    if (received === 0) {
      fs.unlink(filePath, () => {});
      return sendJson(res, 400, { error: 'Empty file.' });
    }
    // Room may have been cleaned up while uploading.
    if (!rooms.has(code)) {
      fs.unlink(filePath, () => {});
      return sendJson(res, 404, { error: 'Room no longer exists.' });
    }
    const track = {
      id: trackId,
      name: cleanTrackName(rawName),
      size: received,
      uploadedBy: member.nickname,
      filePath,
      ext,
    };
    room.queue.push(track);
    broadcast(room, { type: 'queue', queue: publicQueue(room) });
    sendJson(res, 201, { track: publicQueue(room).find((t) => t.id === trackId) });
  });
  out.on('error', () => {
    if (!aborted) sendJson(res, 500, { error: 'Upload failed on the server.' });
  });
  req.on('error', () => {
    out.destroy();
    fs.unlink(filePath, () => {});
  });
}

function handleAudio(req, res, code, trackId) {
  const room = rooms.get(code);
  const track = room && room.queue.find((t) => t.id === trackId);
  if (!track) return sendJson(res, 404, { error: 'Track not found.' });

  fs.stat(track.filePath, (err, stat) => {
    if (err) return sendJson(res, 404, { error: 'Track file is gone.' });
    const size = stat.size;
    const type = AUDIO_TYPES[track.ext] || 'application/octet-stream';
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      let start = match[1] === '' ? null : parseInt(match[1], 10);
      let end = match[2] === '' ? null : parseInt(match[2], 10);
      if (start === null) {
        // Suffix range: last N bytes.
        const suffix = end || 0;
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else if (end === null || end >= size) {
        end = size - 1;
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600, immutable', // track ids are random; content never changes
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(track.filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600, immutable', // track ids are random; content never changes
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(track.filePath).pipe(res);
    }
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendJson(res, 400, { error: 'Bad URL.' });
  }
  const pathname = url.pathname;

  if (pathname === '/api/stats' && req.method === 'GET') {
    return sendJson(res, 200, {
      listening: totalListening(),
      rooms: rooms.size,
      serverTime: Date.now(),
    });
  }

  const uploadMatch = /^\/api\/rooms\/(\d{6})\/upload$/.exec(pathname);
  if (uploadMatch && req.method === 'POST') {
    return handleUpload(req, res, uploadMatch[1], url);
  }

  const audioMatch = /^\/audio\/(\d{6})\/([a-f0-9]{16})$/.exec(pathname);
  if (audioMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    return handleAudio(req, res, audioMatch[1], audioMatch[2]);
  }

  if ((pathname === '/' || pathname === '/index.html') &&
      (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(INDEX_HTML),
      'Cache-Control': 'no-cache',
    });
    return res.end(req.method === 'HEAD' ? undefined : INDEX_HTML);
  }

  sendJson(res, 404, { error: 'Not found.' });
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  sockets.add(ws);
  ws.isAlive = true;
  send(ws, {
    type: 'stats',
    listening: totalListening(),
    rooms: rooms.size,
    serverTime: Date.now(),
  });
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('message', (raw) => {
    try {
      handleMessage(ws, raw);
    } catch (err) {
      console.error('message error', err);
      send(ws, { type: 'error', message: 'Server error.' });
    }
  });
  ws.on('close', () => {
    sockets.delete(ws);
    leaveRoom(ws);
  });
  ws.on('error', () => {});
});

// Drop dead sockets so member lists and counts stay honest.
const heartbeat = setInterval(() => {
  for (const ws of sockets) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log(`E Speaker running at http://localhost:${PORT}`);
});
