/* 胖猫教育客服系统 · 在线版（QW Pages 动态运行时 + Supabase 存储） */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8081;
const HOST = process.env.HOST || '0.0.0.0';
const PUB = path.join(__dirname, 'public');
const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_ANON_KEY;

const rid = n => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();

async function sb(p, method = 'GET', body, prefer) {
  const r = await fetch(SB_URL + '/rest/v1/' + p, {
    method,
    headers: {
      apikey: SB_KEY,
      Authorization: 'Bearer ' + SB_KEY,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!r.ok) throw new Error('DB ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

let cfgCache = null;
async function cfg() {
  if (cfgCache) return cfgCache;
  const rows = await sb('config?select=key,value');
  cfgCache = {};
  for (const r of rows) cfgCache[r.key] = r.value;
  return cfgCache;
}

const adminTokens = new Set();
const pubMsg = m => ({ id: m.id, from: m.sender, type: m.type, content: m.content, ts: Number(m.ts) });

async function getSession(sid, token) {
  const rows = await sb('sessions?id=eq.' + encodeURIComponent(sid) + '&select=*');
  const s = rows && rows[0];
  if (!s || s.token !== token) return null;
  return s;
}
async function getMessages(sid, afterTs) {
  let q = 'messages?sid=eq.' + encodeURIComponent(sid) + '&select=*&order=ts.asc';
  if (afterTs) q += '&ts=gte.' + afterTs;
  return (await sb(q)).map(pubMsg);
}
async function addMessage(sid, sender, type, content) {
  const m = { id: rid(6), sid, sender, type, content, ts: now() };
  await sb('messages', 'POST', m, 'return=minimal');
  await sb('sessions?id=eq.' + sid, 'PATCH', { last_active: m.ts });
  return pubMsg(m);
}
async function sessionSummaries() {
  const [sessions, recent] = await Promise.all([
    sb('sessions?select=id,nickname,created_at,last_active,visitor_typing&order=last_active.desc&limit=100'),
    sb('messages?select=sid,sender,type,content,ts&order=ts.desc&limit=300')
  ]);
  const lastBy = {};
  for (const m of recent) if (!lastBy[m.sid]) lastBy[m.sid] = m;
  return sessions.map(s => {
    const l = lastBy[s.id];
    return {
      id: s.id, nickname: s.nickname, createdAt: Number(s.created_at), lastActive: Number(s.last_active),
      visitorTyping: Number(s.visitor_typing || 0),
      last: l ? { from: l.sender, text: l.type === 'audio' ? '[语音]' : String(l.content).slice(0, 40), ts: Number(l.ts) } : null
    };
  });
}
const pubCp = c => ({ id: c.id, type: c.type, phone: c.phone, desc: c.description, images: c.images || [], nickname: c.nickname || '匿名', ts: Number(c.ts), handled: !!c.handled });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 12 * 1024 * 1024) { reject(new Error('内容过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('请求格式错误')); } });
    req.on('error', reject);
  });
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(res, file) {
  const fp = path.join(PUB, file);
  if (!fp.startsWith(PUB) || !fs.existsSync(fp)) { res.writeHead(404); res.end('Not Found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    /* ---------- 静态 ---------- */
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(res, 'index.html');
    if (req.method === 'GET' && p === '/admin') return serveStatic(res, 'admin.html');
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(res, p.slice(1));

    /* ---------- 访客 ---------- */
    if (req.method === 'GET' && p === '/api/check') {
      const c = await cfg();
      return json(res, 200, { ok: (u.searchParams.get('code') || '').toUpperCase() === c.share_code, brand: '胖猫教育' });
    }
    if (req.method === 'POST' && p === '/api/join') {
      const b = await readBody(req); const c = await cfg();
      if ((b.code || '').toUpperCase() !== c.share_code) return json(res, 200, { error: '分享码无效' });
      const nickname = String(b.nickname || '').trim().slice(0, 30);
      if (!nickname) return json(res, 200, { error: '请填写昵称' });
      const sid = rid(8), token = rid(16), t = now();
      await sb('sessions', 'POST', { id: sid, token, nickname, created_at: t, last_active: t }, 'return=minimal');
      await addMessage(sid, 'advisor', 'text', `您好，我是胖猫教育的咨询顾问，很高兴为您服务。请描述您想咨询的问题（如考试名称、开考时间、目前基础等），我会尽快回复您。`);
      const messages = await getMessages(sid);
      return json(res, 200, { sid, token, nickname, messages });
    }
    if (req.method === 'POST' && p === '/api/resume') {
      const b = await readBody(req);
      const s = await getSession(b.sid, b.token);
      if (!s) return json(res, 200, { error: '会话不存在' });
      return json(res, 200, { nickname: s.nickname, messages: await getMessages(b.sid) });
    }
    if (req.method === 'GET' && p === '/api/poll') {
      const sid = u.searchParams.get('sid'), token = u.searchParams.get('token');
      const after = Number(u.searchParams.get('after')) || 0;
      const s = await getSession(sid, token);
      if (!s) return json(res, 200, { error: '会话不存在' });
      const messages = await getMessages(sid, after);
      return json(res, 200, { messages, typing: now() - Number(s.advisor_typing || 0) < 4000 });
    }
    if (req.method === 'POST' && p === '/api/send') {
      const b = await readBody(req);
      const s = await getSession(b.sid, b.token);
      if (!s) return json(res, 200, { error: '会话不存在' });
      const type = b.type === 'audio' ? 'audio' : 'text';
      const content = String(b.content || '');
      if (!content || content.length > 6 * 1024 * 1024) return json(res, 200, { error: '消息为空或过大' });
      const message = await addMessage(b.sid, 'visitor', type, content);
      return json(res, 200, { ok: true, message });
    }
    if (req.method === 'POST' && p === '/api/typing') {
      const b = await readBody(req);
      const s = await getSession(b.sid, b.token);
      if (s) await sb('sessions?id=eq.' + b.sid, 'PATCH', { visitor_typing: now() });
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/complaint') {
      const b = await readBody(req);
      if (!b.type || !/^1\d{10}$/.test(String(b.phone || ''))) return json(res, 200, { error: '请填写类型和正确的手机号' });
      let nickname = '匿名';
      if (b.sid) {
        const rows = await sb('sessions?id=eq.' + encodeURIComponent(b.sid) + '&select=nickname');
        if (rows && rows[0]) nickname = rows[0].nickname;
      }
      const cp = {
        id: rid(6), type: String(b.type).slice(0, 30), phone: String(b.phone),
        description: String(b.desc || '').slice(0, 800),
        images: (Array.isArray(b.images) ? b.images : []).slice(0, 3).map(String),
        sid: b.sid || null, nickname, ts: now(), handled: false
      };
      await sb('complaints', 'POST', cp, 'return=minimal');
      return json(res, 200, { ok: true });
    }

    /* ---------- 顾问 ---------- */
    if (req.method === 'POST' && p === '/api/admin/login') {
      const b = await readBody(req); const c = await cfg();
      if (String(b.password || '') !== c.admin_password) return json(res, 200, { error: '密码错误' });
      const token = rid(16); adminTokens.add(token);
      return json(res, 200, { token });
    }
    const isAdmin = t => adminTokens.has(t);
    if (p.startsWith('/api/admin/')) {
      const body = req.method === 'POST' ? await readBody(req) : null;
      const token = req.method === 'GET' ? u.searchParams.get('token') : body.token;
      if (!isAdmin(token)) return json(res, 200, { error: '登录已失效，请重新登录' });

      if (req.method === 'GET' && p === '/api/admin/data') {
        const c = await cfg();
        const [sessions, cps] = await Promise.all([
          sessionSummaries(),
          sb('complaints?select=*&order=ts.desc&limit=100')
        ]);
        return json(res, 200, { shareCode: c.share_code, sessions, complaints: cps.map(pubCp) });
      }
      if (req.method === 'GET' && p === '/api/admin/poll') {
        const sid = u.searchParams.get('sid') || '';
        const after = Number(u.searchParams.get('after')) || 0;
        const sessions = await sessionSummaries();
        let messages = [], typing = false;
        if (sid) {
          messages = await getMessages(sid, after);
          const s = sessions.find(x => x.id === sid);
          typing = !!s && now() - s.visitorTyping < 4000;
        }
        const cpRows = await sb('complaints?handled=eq.false&select=id');
        return json(res, 200, { sessions, messages, typing, cpUnhandled: cpRows.length });
      }
      if (req.method === 'GET' && p === '/api/admin/messages') {
        const sid = u.searchParams.get('sid');
        const rows = await sb('sessions?id=eq.' + encodeURIComponent(sid) + '&select=nickname');
        if (!rows || !rows[0]) return json(res, 200, { error: '会话不存在' });
        return json(res, 200, { nickname: rows[0].nickname, messages: await getMessages(sid) });
      }
      if (req.method === 'GET' && p === '/api/admin/complaints') {
        const cps = await sb('complaints?select=*&order=ts.desc&limit=100');
        return json(res, 200, { complaints: cps.map(pubCp) });
      }
      if (req.method === 'POST' && p === '/api/admin/send') {
        const content = String(body.content || '').trim();
        if (!content || !body.sid) return json(res, 200, { error: '消息为空' });
        const message = await addMessage(body.sid, 'advisor', 'text', content.slice(0, 4000));
        return json(res, 200, { ok: true, message });
      }
      if (req.method === 'POST' && p === '/api/admin/typing') {
        if (body.sid) await sb('sessions?id=eq.' + encodeURIComponent(body.sid), 'PATCH', { advisor_typing: now() });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/complaint-handle') {
        await sb('complaints?id=eq.' + encodeURIComponent(body.id), 'PATCH', { handled: true });
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'Not Found' });
  } catch (e) {
    json(res, 500, { error: '服务异常：' + e.message });
  }
});

server.listen(PORT, HOST, () => console.log('胖猫教育客服系统（在线版）listening on ' + HOST + ':' + PORT));