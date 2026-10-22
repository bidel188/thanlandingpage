// Server landing + admin, dữ liệu lưu trên PostgreSQL. Chạy: npm start (cần DATABASE_URL)
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const auth = require('./auth');
const { buildXlsx } = require('./xlsx');
// sharp: thu nhỏ ảnh + đổi sang WebP. Thiếu thư viện thì vẫn chạy, phục vụ ảnh gốc.
let sharp = null;
try { sharp = require('sharp'); } catch { console.log('⚠️ Chưa cài sharp: ảnh được phục vụ bản gốc'); }

const PORT = process.env.PORT || 3000;
const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_JSON = 2 * 1024 * 1024;
const page = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const PAGES = { index: page('index.html'), admin: page('admin.html'), login: page('login.html') };

/* ---------- Helpers ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function send(res, code, body, headers = {}) {
  const isJson = !(typeof body === 'string' || Buffer.isBuffer(body));
  res.writeHead(code, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
const redirect = (res, to) => { res.writeHead(302, { Location: to }); res.end(); };

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, `Dữ liệu quá lớn (tối đa ${Math.round(limit / 1048576)}MB)`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  try { return JSON.parse((await readBody(req, MAX_JSON)).toString('utf8')); }
  catch (e) { throw e instanceof HttpError ? e : new HttpError(400, 'JSON không hợp lệ'); }
}

const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https';
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const getCookie = (req, name) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];
function sessionCookie(req, token, maxAge) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}

// Chống CSRF: request ghi phải có header riêng + Origin trùng với tên miền đang chạy
function checkCsrf(req) {
  if (req.headers['x-requested-with'] !== 'admin') throw new HttpError(403, 'Yêu cầu không hợp lệ');
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === host; } catch {}
    if (!ok) throw new HttpError(403, 'Yêu cầu không hợp lệ');
  }
}

async function requireUser(req) {
  const user = await auth.getSessionUser(getCookie(req, 'sid'));
  if (!user) throw new HttpError(401, 'Chưa đăng nhập hoặc phiên đã hết hạn');
  return user;
}

/* ---------- Nội dung (cache trong bộ nhớ, xoá khi lưu) ---------- */
let contentCache = null;
// Bổ sung các phần mới (VD popup báo giá) cho nội dung đã lưu từ phiên bản cũ
function withDefaults(c) {
  const def = JSON.parse(page('content.json'));
  for (const k of Object.keys(def)) if (c[k] === undefined) c[k] = def[k];
  return c;
}
const getContent = async () => (contentCache ??= withDefaults(await db.getContent()));

/* ---------- Khách để lại thông tin (form báo giá) ---------- */
const leadHits = new Map();
function leadRateLimited(ip) {
  const now = Date.now(), hits = (leadHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  hits.push(now); leadHits.set(ip, hits);
  if (leadHits.size > 10000) leadHits.clear();
  return hits.length > 5; // tối đa 5 lần gửi / 10 phút / IP
}
async function createLead(req) {
  const b = await readJson(req);
  if (b.website) return; // ô ẩn chống bot: người thật không điền
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  const name = str(b.name, 100), phone = str(b.phone, 20);
  if (name.length < 2) throw new HttpError(400, 'Vui lòng nhập họ tên.');
  if (!/^[+\d][\d\s.()-]{7,19}$/.test(phone)) throw new HttpError(400, 'Số điện thoại chưa đúng.');
  if (leadRateLimited(clientIp(req))) throw new HttpError(429, 'Bạn đã gửi nhiều lần, vui lòng thử lại sau ít phút.');
  const lead = { name, phone, company: str(b.company, 150), need: str(b.need, 2000), page: str(b.page, 300),
    application: str(b.application, 100), volume: str(b.volume, 100), source: str(b.source, 1000) };
  await db.pool.query(
    'INSERT INTO leads (name, phone, company, need, page, ip, application, volume, source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [lead.name, lead.phone, lead.company, lead.need, lead.page, clientIp(req), lead.application, lead.volume, lead.source]
  );
  console.log(`  📥 Khách mới: ${name} - ${phone}`);
  notifyTelegram(lead); // không chờ: khách nhận phản hồi ngay, lỗi Telegram không ảnh hưởng form
}

/* ---------- Báo Telegram khi có khách mới ---------- */
// Cần TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (nhiều chat cách nhau dấu phẩy). Thiếu 1 trong 2 = tắt
const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHATS = String(process.env.TELEGRAM_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
const telegramOn = !!(TG_TOKEN && TG_CHATS.length);

function notifyTelegram(l) {
  if (!telegramOn) return;
  const s = parseSource(l.source);
  const text = [
    '🔔 <b>Khách mới để lại thông tin</b>',
    `👤 <b>${escHtml(l.name)}</b>`,
    `📞 <code>${escHtml(l.phone)}</code>`,
    l.company && `🏢 ${escHtml(l.company)}`,
    l.application && `🏭 Ứng dụng: ${escHtml(l.application)}`,
    l.volume && `📦 Sản lượng: ${escHtml(l.volume)}`,
    l.need && `📝 ${escHtml(l.need)}`,
    `🔎 ${escHtml([s.channel, s.keyword && 'từ khóa: ' + s.keyword, s.campaign && 'chiến dịch: ' + s.campaign].filter(Boolean).join(' · '))}`,
    l.page && `📄 ${escHtml(pagePath(l.page))}`,
    `🕒 ${vnTime(new Date())}`,
  ].filter(Boolean).join('\n');
  for (const chat of TG_CHATS) {
    fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(10000),
    })
      .then(async (r) => { if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`); })
      .catch((e) => console.error(`  ⚠️ Không gửi được Telegram tới ${chat}:`, e.message));
  }
}

/* ---------- Xuất danh sách khách ra Excel ---------- */
// Tách nguồn khách (chuỗi gclid/utm lưu khi gửi form) thành các cột dễ đọc
function parseSource(s) {
  const p = new URLSearchParams(s || '');
  const ads = p.get('gclid') || p.get('gbraid') || p.get('wbraid');
  let ref = '';
  try { ref = p.get('ref') ? new URL(p.get('ref')).hostname : ''; } catch {}
  return {
    channel: ads ? 'Google Ads' : p.get('utm_source') ? [p.get('utm_source'), p.get('utm_medium')].filter(Boolean).join(' / ') : ref ? 'Giới thiệu: ' + ref : 'Trực tiếp',
    keyword: p.get('utm_term') || '',
    campaign: p.get('utm_campaign') || '',
    landing: p.get('landing') || '',
  };
}
const vnTime = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(new Date(d));
const pagePath = (u) => { try { return new URL(u).pathname; } catch { return u; } };

async function exportLeads(res, onlyNew) {
  const { rows } = await db.pool.query(
    `SELECT name, phone, company, application, volume, need, source, page, done, created_at FROM leads ${onlyNew ? 'WHERE NOT done ' : ''}ORDER BY id DESC`
  );
  const table = [['Thời gian', 'Họ tên', 'Số điện thoại', 'Công ty', 'Ứng dụng', 'Sản lượng', 'Nhu cầu', 'Nguồn', 'Từ khóa', 'Chiến dịch', 'Trang gửi form', 'Đã liên hệ']];
  for (const l of rows) {
    const s = parseSource(l.source);
    table.push([vnTime(l.created_at), l.name, l.phone, l.company, l.application, l.volume, l.need, s.channel, s.keyword, s.campaign, pagePath(l.page), l.done ? 'Rồi' : 'Chưa']);
  }
  const file = buildXlsx(table, { sheetName: 'Khách hàng', widths: [17, 22, 15, 26, 24, 14, 40, 16, 26, 18, 22, 11] });
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="khach-hang-${stamp}.xlsx"`,
    'Content-Length': file.length,
    'Cache-Control': 'no-store',
  });
  res.end(file);
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LINE_SEPS = new RegExp('[' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
const jsonForScript = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(LINE_SEPS, (c) => '\\u' + c.charCodeAt(0).toString(16));

// Nhúng sẵn nội dung vào HTML: trang hiện ngay, Google đọc được tiêu đề/mô tả
async function renderIndex(slug) {
  const c = await getContent();
  const page = slug ? (c.pages?.items || []).find((x) => x.slug === slug) : null;
  if (slug && !page) return null;
  const site = String(c.seo?.siteName || '').trim();
  const title = page ? (site ? `${page.title} | ${site}` : page.title) : c.seo?.title;
  const desc = page ? page.subtitle : c.seo?.description;
  // Google Tag Manager: chỉ nhúng khi admin nhập mã hợp lệ; không chạy trong khung xem trước của admin
  const gtm = String(c.seo?.gtmId || '').trim().toUpperCase();
  const gtmTag = /^GTM-[A-Z0-9]{4,12}$/.test(gtm) ? `<script>if(!/[?&]preview/.test(location.search)){(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${gtm}');}</script>
` : '';
  return PAGES.index
    .replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${gtmTag}`)
    .replace('<title>Loading…</title>', `<title>${escHtml(title)}</title>`)
    .replace('<meta name="description" content="">', `<meta name="description" content="${escHtml(desc)}">`)
    .replace('</head>', `<script>window.__CONTENT__=${jsonForScript(c)}${page ? ';window.__PAGE__=' + jsonForScript(slug) : ''}</script>
</head>`);
}

/* ---------- Ảnh: nhận diện theo nội dung file, không tin đuôi file ---------- */
function detectImage(buf) {
  const hex = buf.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e47')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('47494638')) return 'image/gif';
  if (hex.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (/^ftypavi[fs]$/.test(buf.subarray(4, 12).toString())) return 'image/avif';
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(buf.subarray(0, 2048).toString('utf8').replace(/^﻿/, ''))) return 'image/svg+xml';
  return null;
}

async function uploadImage(req, user) {
  const buf = await readBody(req, MAX_IMAGE);
  if (!buf.length) throw new HttpError(400, 'File rỗng');
  const mime = detectImage(buf);
  if (!mime) throw new HttpError(400, 'Chỉ nhận ảnh JPG, PNG, WebP, GIF, AVIF, SVG');
  let name = 'image';
  try { name = decodeURIComponent(req.headers['x-filename'] || 'image').slice(0, 120); } catch {}
  const { rows } = await db.pool.query(
    'INSERT INTO images (filename, mime, size, data, uploaded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [name, mime, buf.length, buf, user.id]
  );
  return { url: `/img/${rows[0].id}` };
}

// /img/N?w=800 -> bản WebP rộng tối đa 800px (chỉ các bề rộng cho phép, tránh bị spam tạo ảnh)
const IMG_WIDTHS = new Set([240, 400, 600, 800, 1200, 1920]);
const variants = new Map(); // "id:w" -> Buffer, giữ tối đa 200 bản trong RAM
const IMG_HEADERS = {
  'Cache-Control': 'public, max-age=31536000, immutable',
  // SVG có thể chứa script: chặn chạy khi mở trực tiếp
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
};

async function serveImage(res, id, w = 0) {
  const want = sharp && IMG_WIDTHS.has(w) ? `${id}:${w}` : null;
  if (want && variants.has(want)) {
    const buf = variants.get(want);
    res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': buf.length, ...IMG_HEADERS });
    return res.end(buf);
  }
  const { rows } = await db.pool.query('SELECT mime, data FROM images WHERE id = $1', [id]);
  if (!rows[0]) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  let { mime, data } = rows[0];
  if (want && /^image\/(png|jpeg|webp|avif)$/.test(mime)) {
    try {
      const buf = await sharp(data).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
      variants.set(want, buf);
      if (variants.size > 200) variants.delete(variants.keys().next().value);
      mime = 'image/webp'; data = buf;
    } catch (e) { console.error('⚠️ Không thu nhỏ được ảnh', id, e.message); }
  }
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length, ...IMG_HEADERS });
  res.end(data);
}

/* ---------- Routes ---------- */
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname, m = req.method;

  if (m === 'GET') {
    if (p === '/' || p === '/index.html') return send(res, 200, await renderIndex());
    const sub = p.match(/^\/p\/([a-z0-9-]{1,80})\/?$/);
    if (sub) {
      const html = await renderIndex(sub[1]);
      // Không có trang: vẫn trả giao diện (hiện "Không tìm thấy trang") kèm mã 404
      return send(res, html ? 200 : 404, html || (await renderIndex()).replace('</head>', '<script>window.__PAGE__="404"</script></head>'));
    }
    if (p === '/login') return (await auth.getSessionUser(getCookie(req, 'sid'))) ? redirect(res, '/admin') : send(res, 200, PAGES.login);
    if (p === '/admin' || p === '/admin.html') return (await auth.getSessionUser(getCookie(req, 'sid'))) ? send(res, 200, PAGES.admin) : redirect(res, '/login');
    if (p === '/health') return send(res, 200, { ok: true });
    const img = p.match(/^\/img\/(\d{1,10})$/);
    if (img) return serveImage(res, +img[1], +url.searchParams.get('w') || 0);
    if (p === '/api/content') return send(res, 200, await getContent());
    if (p === '/api/me') return send(res, 200, await requireUser(req));
    if (p === '/api/default-content') {
      await requireUser(req);
      return send(res, 200, JSON.parse(page('content.json')));
    }
    if (p === '/api/leads') {
      await requireUser(req);
      const { rows } = await db.pool.query('SELECT id, name, phone, company, need, page, application, volume, source, done, created_at FROM leads ORDER BY id DESC LIMIT 500');
      return send(res, 200, rows);
    }
    if (p === '/api/leads.xlsx') {
      await requireUser(req);
      return exportLeads(res, url.searchParams.get('filter') === 'new');
    }
    if (p === '/api/users') {
      await requireUser(req);
      const { rows } = await db.pool.query('SELECT id, username, created_at FROM users ORDER BY id');
      return send(res, 200, rows);
    }
    return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  }

  checkCsrf(req);

  if (m === 'POST' && p === '/api/login') {
    const ip = clientIp(req), wait = auth.loginBlocked(ip);
    if (wait) throw new HttpError(429, `Sai quá nhiều lần. Thử lại sau ${wait} phút.`);
    const { username, password } = await readJson(req);
    const user = await auth.checkLogin(username, password);
    if (!user) { auth.recordFail(ip); throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu'); }
    auth.clearFails(ip);
    const token = await auth.createSession(user.id);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, token, 7 * 86400) });
  }
  if (m === 'POST' && p === '/api/logout') {
    await auth.deleteSession(getCookie(req, 'sid'));
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (m === 'POST' && p === '/api/leads') { await createLead(req); return send(res, 200, { ok: true }); }

  const user = await requireUser(req);

  const lead = p.match(/^\/api\/leads\/(\d+)$/);
  if (lead && m === 'PATCH') {
    const { done } = await readJson(req);
    await db.pool.query('UPDATE leads SET done = $1 WHERE id = $2', [!!done, +lead[1]]);
    return send(res, 200, { ok: true });
  }
  if (lead && m === 'DELETE') {
    await db.pool.query('DELETE FROM leads WHERE id = $1', [+lead[1]]);
    return send(res, 200, { ok: true });
  }

  if (m === 'PUT' && p === '/api/content') {
    const data = await readJson(req);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.hero || !data.footer) throw new HttpError(400, 'Nội dung không hợp lệ');
    await db.saveContent(data, user.id);
    contentCache = withDefaults(data);
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/upload') return send(res, 200, await uploadImage(req, user));
  if (m === 'POST' && p === '/api/users') {
    const { username, password } = await readJson(req);
    return send(res, 200, await auth.createUser(String(username || '').trim(), password));
  }
  const del = p.match(/^\/api\/users\/(\d+)$/);
  if (m === 'DELETE' && del) {
    if (+del[1] === user.id) throw new HttpError(400, 'Không thể tự xoá tài khoản đang đăng nhập');
    await db.pool.query('DELETE FROM users WHERE id = $1', [+del[1]]);
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/password') {
    const { current, next } = await readJson(req);
    await auth.changePassword(user.id, current, next);
    await auth.deleteOtherSessions(user.id, getCookie(req, 'sid'));
    return send(res, 200, { ok: true });
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    await route(req, res);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Lỗi máy chủ' });
  }
});

(async () => {
  await db.migrate();
  await auth.ensureFirstAdmin();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  Landing: http://localhost:${PORT}/\n  Admin:   http://localhost:${PORT}/admin\n  Telegram: ${telegramOn ? `bật (${TG_CHATS.length} chat)` : 'tắt'}\n`);
  });
})().catch((e) => { console.error('Không khởi động được:', e.message); process.exit(1); });
