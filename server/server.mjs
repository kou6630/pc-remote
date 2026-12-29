import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { acceptWebSocket } from './ws.mjs';
import {
  hashPassword,
  verifyPassword,
  deriveEndpointKey,
  encryptEndpointWithKey,
  randomToken,
  generateTempPassword
} from './crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DOCS_DIR = path.join(ROOT, 'docs');
const BIN_DIR = path.join(ROOT, 'bin');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const BUTTONS_PATH = path.join(DATA_DIR, 'buttons.json');
const ENDPOINT_PATH = path.join(DOCS_DIR, 'endpoint.json');
const AGENT_EXE = path.join(ROOT, 'agent', 'RemoteAgent.exe');
const CLOUDFLARED_EXE = path.join(BIN_DIR, 'cloudflared.exe');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(DOCS_DIR, { recursive: true });

const DEFAULT_BUTTONS = [
  { id: 'copy', label: 'コピー', icon: '📋', type: 'hotkey', vk: 0x43, mods: ['ctrl'] },
  { id: 'paste', label: '貼付', icon: '📌', type: 'hotkey', vk: 0x56, mods: ['ctrl'] },
  { id: 'undo', label: '元に戻す', icon: '↩️', type: 'hotkey', vk: 0x5A, mods: ['ctrl'] },
  { id: 'desktop', label: 'デスクトップ', icon: '🖥️', type: 'hotkey', vk: 0x44, mods: ['win'] },
  { id: 'alttab', label: 'アプリ切替', icon: '🔀', type: 'hotkey', vk: 0x09, mods: ['alt'] },
  { id: 'taskview', label: 'タスク一覧', icon: '🪟', type: 'hotkey', vk: 0x09, mods: ['win'] },
  { id: 'volup', label: '音量＋', icon: '🔊', type: 'hotkey', vk: 0xAF, mods: [] },
  { id: 'voldown', label: '音量−', icon: '🔉', type: 'hotkey', vk: 0xAE, mods: [] },
  { id: 'mute', label: 'ミュート', icon: '🔇', type: 'hotkey', vk: 0xAD, mods: [] },
  { id: 'playpause', label: '再生/停止', icon: '⏯️', type: 'hotkey', vk: 0xB3, mods: [] },
  { id: 'esc', label: 'Esc', icon: '⎋', type: 'hotkey', vk: 0x1B, mods: [] },
  { id: 'enter', label: 'Enter', icon: '↵', type: 'hotkey', vk: 0x0D, mods: [] },
  { id: 'notepad', label: 'メモ帳', icon: '📝', type: 'command', command: 'notepad.exe' },
  { id: 'explorer', label: 'フォルダ', icon: '📁', type: 'command', command: 'explorer.exe' },
  { id: 'lock', label: '画面ロック', icon: '🔒', type: 'lock' }
];

function loadJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function loadConfig() {
  const cfg = loadJson(CONFIG_PATH, {
    port: 39180,
    githubPagesOrigin: 'https://kou6630.github.io',
    mustChangePassword: false,
    auth: null,
    endpointKey: null
  });
  return cfg;
}

function loadButtons() {
  if (!fs.existsSync(BUTTONS_PATH)) {
    saveJson(BUTTONS_PATH, DEFAULT_BUTTONS);
    return DEFAULT_BUTTONS;
  }
  const btns = loadJson(BUTTONS_PATH, DEFAULT_BUTTONS);
  return Array.isArray(btns) ? btns : DEFAULT_BUTTONS;
}

function setPasswordOnConfig(cfg, password, mustChange = false) {
  cfg.auth = hashPassword(password);
  cfg.endpointKey = deriveEndpointKey(password);
  cfg.mustChangePassword = mustChange;
  saveJson(CONFIG_PATH, cfg);
}

// CLI mode: --change-password / --init-password
const args = process.argv.slice(2);
if (args.includes('--set-password-interactive')) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('新しいパスワードを入力してください (6文字以上): ', (pw) => {
    rl.close();
    const trimmed = pw.trim();
    if (trimmed.length < 6) {
      console.error('エラー: パスワードは6文字以上にしてください。');
      process.exit(1);
    }
    const cfg = loadConfig();
    setPasswordOnConfig(cfg, trimmed, false);
    console.log('パスワードを更新しました。サーバーを再起動すると新しいパスワードで暗号化URLが反映されます。');
    process.exit(0);
  });
  await new Promise(() => {});
}

let config = loadConfig();
let buttons = loadButtons();

const initPwIdx = args.indexOf('--init-password');
if (initPwIdx !== -1 && args[initPwIdx + 1]) {
  setPasswordOnConfig(config, args[initPwIdx + 1], true);
  console.log('[AUTH] Initial password configured.');
} else if (args.includes('--auto-init') && !config.auth) {
  const temp = generateTempPassword();
  setPasswordOnConfig(config, temp, true);
  console.log(`[AUTH] TEMP_PASSWORD=${temp}`);
} else if (!config.auth) {
  const temp = generateTempPassword();
  setPasswordOnConfig(config, temp, true);
  console.log(`[AUTH] 初回パスワードを自動生成しました: ${temp}`);
  console.log('[AUTH] ログイン後、ブラウザ画面から好きなパスワードに変更できます。');
}

const PORT = Number(process.env.PORT || config.port || 39180);
const NO_TUNNEL = args.includes('--no-tunnel');
const NO_PUSH = args.includes('--no-push');

// Session & brute-force protection
const sessions = new Map(); // token -> { createdAt, ip }
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const loginFailures = new Map(); // ip -> { count, lockedUntil }
const MAX_FAILURES = 5;
const LOCKOUT_MS = 60 * 1000;

function getClientIp(req) {
  const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function checkLockout(ip) {
  const rec = loginFailures.get(ip);
  if (!rec) return 0;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
    return Math.ceil((rec.lockedUntil - Date.now()) / 1000);
  }
  if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
    loginFailures.delete(ip);
  }
  return 0;
}

function recordFailure(ip) {
  const rec = loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_FAILURES) {
    rec.lockedUntil = Date.now() + LOCKOUT_MS;
    rec.count = 0;
  }
  loginFailures.set(ip, rec);
}

function verifyToken(token) {
  if (!token) return false;
  const s = sessions.get(token);
  if (!s) return false;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessions.delete(token);
    return false;
  }
  return true;
}

// Persistent C# RemoteAgent
let agent = null;
let agentBuf = Buffer.alloc(0);
let monitors = [];
let lastStatus = { locked: false, message: '' };
const wsClients = new Set();

function sendToAgent(obj) {
  if (!agent || !agent.stdin || !agent.stdin.writable) return;
  try {
    agent.stdin.write(JSON.stringify(obj) + '\n');
  } catch {}
}

function updateStreamingState() {
  sendToAgent({ cmd: wsClients.size > 0 ? 'start' : 'stop' });
}

function startAgent() {
  if (!fs.existsSync(AGENT_EXE)) {
    console.error(`[AGENT] Not found: ${AGENT_EXE}`);
    return;
  }
  agent = spawn(AGENT_EXE, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  agentBuf = Buffer.alloc(0);

  agent.stdout.on('data', (chunk) => {
    agentBuf = agentBuf.length ? Buffer.concat([agentBuf, chunk]) : chunk;
    while (agentBuf.length >= 5) {
      const len = agentBuf.readUInt32BE(0);
      const type = agentBuf[4];
      if (agentBuf.length < 5 + len) break;
      const payload = agentBuf.subarray(5, 5 + len);
      agentBuf = agentBuf.subarray(5 + len);

      if (type === 1) {
        // Binary image frame -> send to clients without excessive backpressure
        for (const ws of wsClients) {
          if (!ws.closed && ws.bufferedAmount < 1048576) {
            ws.sendBinary(payload);
          }
        }
      } else if (type === 2) {
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'monitors') {
            monitors = msg.monitors || [];
          } else if (msg.type === 'status') {
            lastStatus = { locked: !!msg.locked, message: msg.message || '' };
          }
          const txt = JSON.stringify(msg);
          for (const ws of wsClients) {
            if (!ws.closed) ws.sendText(txt);
          }
        } catch {}
      }
    }
  });

  agent.stderr.on('data', (d) => {
    process.stderr.write('[AGENT ERR] ' + d.toString());
  });

  agent.on('exit', (code) => {
    console.warn(`[AGENT] exited (${code}), restarting in 2s...`);
    agent = null;
    setTimeout(startAgent, 2000);
  });

  if (wsClients.size > 0) updateStreamingState();
}

// Git push encrypted endpoint.json
let currentTunnelUrl = null;
let pushQueue = Promise.resolve();

function publishEndpoint(url) {
  if (!url || !config.endpointKey) return Promise.resolve();
  currentTunnelUrl = url;
  const encrypted = encryptEndpointWithKey(url, config.endpointKey);
  saveJson(ENDPOINT_PATH, encrypted);
  console.log(`[TUNNEL] Encrypted endpoint saved -> ${ENDPOINT_PATH}`);

  if (NO_PUSH) return Promise.resolve();

  pushQueue = pushQueue.then(() => new Promise((resolve) => {
    const gitDir = path.join(ROOT, '.git');
    if (!fs.existsSync(gitDir)) {
      console.log('[GIT] Not a git repo yet, skipping push.');
      return resolve();
    }
    execFile('git', ['-C', ROOT, 'add', 'docs/endpoint.json'], (e1) => {
      if (e1) { console.error('[GIT] add failed:', e1.message); return resolve(); }
      execFile('git', ['-C', ROOT, 'commit', '-m', 'chore: update encrypted endpoint'], (e2) => {
        if (e2) {
          // possibly no changes
          return resolve();
        }
        execFile('git', ['-C', ROOT, 'push', 'origin', 'main'], (e3, stdout, stderr) => {
          if (e3) {
            console.error('[GIT] push failed:', stderr || e3.message);
          } else {
            console.log('[GIT] Encrypted endpoint pushed to GitHub!');
          }
          resolve();
        });
      });
    });
  }));
  return pushQueue;
}

// Cloudflare Quick Tunnel
let cfProc = null;

function startTunnel() {
  if (NO_TUNNEL) return;
  if (!fs.existsSync(CLOUDFLARED_EXE)) {
    console.warn(`[TUNNEL] cloudflared.exe not found at ${CLOUDFLARED_EXE}. Running in local mode only.`);
    return;
  }
  console.log('[TUNNEL] Starting Cloudflare Quick Tunnel...');
  cfProc = spawn(CLOUDFLARED_EXE, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let found = false;
  const onLine = (data) => {
    const txt = data.toString('utf8');
    const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (m && !found) {
      found = true;
      console.log(`[TUNNEL] Ready: ${m[0]}`);
      publishEndpoint(m[0]);
    }
  };
  cfProc.stdout.on('data', onLine);
  cfProc.stderr.on('data', onLine);

  cfProc.on('exit', (code) => {
    console.warn(`[TUNNEL] cloudflared exited (${code}), restarting in 5s...`);
    cfProc = null;
    setTimeout(startTunnel, 5000);
  });
}

// Execute custom button action
function executeAction(action) {
  if (!action || typeof action !== 'object') return;
  if (action.type === 'hotkey') {
    sendToAgent({ cmd: 'key', vk: Number(action.vk || 0), action: 'tap', mods: Array.isArray(action.mods) ? action.mods : [] });
  } else if (action.type === 'text') {
    sendToAgent({ cmd: 'paste_text', text: String(action.text || '') });
  } else if (action.type === 'lock') {
    sendToAgent({ cmd: 'lock' });
  } else if (action.type === 'url' && typeof action.url === 'string' && /^https?:\/\//i.test(action.url)) {
    spawn('cmd.exe', ['/c', 'start', '', action.url], { detached: true, stdio: 'ignore' }).unref();
  } else if (action.type === 'command' && typeof action.command === 'string' && action.command.trim()) {
    spawn('cmd.exe', ['/c', action.command.trim()], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
}

// HTTP helpers
function setCors(req, res) {
  const origin = req.headers.origin;
  const allowed = [
    config.githubPagesOrigin || 'https://kou6630.github.io',
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`
  ];
  if (origin && (allowed.includes(origin) || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:') || origin.endsWith('.github.io'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJsonRes(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 256 * 1024) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function getAuthToken(req, urlObj) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return urlObj.searchParams.get('token') || '';
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = urlObj.pathname;

  try {
    if (req.method === 'GET' && p === '/api/ping') {
      return sendJsonRes(res, 200, { ok: true, host: os.hostname() });
    }

    if (req.method === 'POST' && p === '/api/login') {
      const ip = getClientIp(req);
      const waitSec = checkLockout(ip);
      if (waitSec > 0) {
        return sendJsonRes(res, 429, { error: `連続失敗のためロック中です。${waitSec}秒後に再試行してください。` });
      }
      const body = await readBody(req);
      const pw = typeof body.password === 'string' ? body.password : '';
      if (!verifyPassword(pw, config.auth)) {
        recordFailure(ip);
        console.warn(`[AUTH] Failed login attempt from ${ip}`);
        return sendJsonRes(res, 401, { error: 'パスワードが違います。' });
      }
      loginFailures.delete(ip);
      const token = randomToken(32);
      sessions.set(token, { createdAt: Date.now(), ip });
      console.log(`[AUTH] Login success from ${ip}`);
      return sendJsonRes(res, 200, {
        ok: true,
        token,
        host: os.hostname(),
        monitors,
        buttons,
        status: lastStatus,
        mustChangePassword: !!config.mustChangePassword
      });
    }

    // Authenticated API routes
    if (p.startsWith('/api/')) {
      const token = getAuthToken(req, urlObj);
      if (!verifyToken(token)) {
        return sendJsonRes(res, 401, { error: 'セッションが無効です。再ログインしてください。' });
      }

      if (req.method === 'POST' && p === '/api/change-password') {
        const body = await readBody(req);
        const currentPw = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const newPw = typeof body.newPassword === 'string' ? body.newPassword.trim() : '';
        if (!verifyPassword(currentPw, config.auth)) {
          return sendJsonRes(res, 400, { error: '現在のパスワードが一致しません。' });
        }
        if (newPw.length < 6) {
          return sendJsonRes(res, 400, { error: '新しいパスワードは6文字以上にしてください。' });
        }
        setPasswordOnConfig(config, newPw, false);
        if (currentTunnelUrl) {
          await publishEndpoint(currentTunnelUrl);
        }
        console.log('[AUTH] Password changed via Web UI and endpoint re-encrypted.');
        return sendJsonRes(res, 200, { ok: true, repushed: !!currentTunnelUrl && !NO_PUSH });
      }

      if (req.method === 'GET' && p === '/api/buttons') {
        return sendJsonRes(res, 200, { ok: true, buttons });
      }

      if (req.method === 'POST' && p === '/api/buttons') {
        const body = await readBody(req);
        if (!Array.isArray(body.buttons)) {
          return sendJsonRes(res, 400, { error: 'buttons must be an array' });
        }
        buttons = body.buttons.slice(0, 60).map((b, i) => ({
          id: String(b.id || `btn_${Date.now()}_${i}`),
          label: String(b.label || 'ボタン').slice(0, 24),
          icon: String(b.icon || '⚡').slice(0, 4),
          type: ['hotkey', 'text', 'command', 'url', 'lock'].includes(b.type) ? b.type : 'hotkey',
          vk: Number(b.vk || 0),
          mods: Array.isArray(b.mods) ? b.mods.filter((m) => ['ctrl', 'alt', 'shift', 'win'].includes(m)) : [],
          text: typeof b.text === 'string' ? b.text : '',
          command: typeof b.command === 'string' ? b.command : '',
          url: typeof b.url === 'string' ? b.url : ''
        }));
        saveJson(BUTTONS_PATH, buttons);
        return sendJsonRes(res, 200, { ok: true, buttons });
      }

      if (req.method === 'POST' && p === '/api/action') {
        const body = await readBody(req);
        executeAction(body.action);
        return sendJsonRes(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/logout') {
        sessions.delete(token);
        return sendJsonRes(res, 200, { ok: true });
      }

      return sendJsonRes(res, 404, { error: 'Not found' });
    }

    // Serve local preview of docs/index.html for LAN/local testing
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const htmlPath = path.join(DOCS_DIR, 'index.html');
      if (fs.existsSync(htmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(htmlPath).pipe(res);
        return;
      }
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    sendJsonRes(res, 500, { error: err.message });
  }
});

server.on('upgrade', (req, socket) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (urlObj.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  const token = getAuthToken(req, urlObj);
  if (!verifyToken(token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const ws = acceptWebSocket(req, socket);
  if (!ws) return;
  wsClients.add(ws);
  console.log(`[WS] Client connected (total: ${wsClients.size})`);
  ws.sendText(JSON.stringify({ type: 'monitors', monitors }));
  if (lastStatus.locked) ws.sendText(JSON.stringify({ type: 'status', ...lastStatus }));
  updateStreamingState();

  const pingTimer = setInterval(() => {
    if (!ws.closed) ws.ping();
  }, 20000);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    try {
      const msg = JSON.parse(data);
      if (msg.cmd === 'action') {
        executeAction(msg.action);
      } else if (['config', 'move', 'rmove', 'down', 'up', 'click', 'dblclick', 'wheel', 'key', 'text', 'paste_text', 'monitors', 'lock'].includes(msg.cmd)) {
        sendToAgent(msg);
      }
    } catch {}
  });

  ws.on('close', () => {
    clearInterval(pingTimer);
    wsClients.delete(ws);
    console.log(`[WS] Client disconnected (total: ${wsClients.size})`);
    updateStreamingState();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[SERVER] Listening on http://127.0.0.1:${PORT}`);
  startAgent();
  startTunnel();
});

function shutdown() {
  console.log('[SERVER] Shutting down...');
  if (cfProc) { try { cfProc.kill(); } catch {} }
  if (agent) { try { sendToAgent({ cmd: 'quit' }); agent.kill(); } catch {} }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
