// Server landing + admin, dữ liệu lưu trên PostgreSQL. Chạy: npm start (cần DATABASE_URL)
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const auth = require('./auth');
const { buildXlsx } = require('./xlsx');
const dns = require('dns').promises;
const crypto = require('crypto');
const blog = require('./blog-render');
const ai = require('./ai');
// sharp: thu nhỏ ảnh + đổi sang WebP. Thiếu thư viện thì vẫn chạy, phục vụ ảnh gốc.
let sharp = null;
try { sharp = require('sharp'); } catch { console.log('⚠️ Chưa cài sharp: ảnh được phục vụ bản gốc'); }

const PORT = process.env.PORT || 3000;
const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_JSON = 2 * 1024 * 1024;
const page = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const PAGES = { index: page('index.html'), admin: page('admin.html'), login: page('login.html'), posts: page('posts.html'), products: page('products.html') };
// File tĩnh cho trang bài viết; kèm mã phiên bản để trình duyệt cache lâu mà vẫn nhận bản mới khi deploy
const ASSETS = Object.fromEntries(['blog.css', 'blog-render.js'].map((f) => {
  const body = fs.readFileSync(path.join(__dirname, f));
  return [f, { body, type: f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', v: crypto.createHash('md5').update(body).digest('hex').slice(0, 8) }];
}));
const asset = (f) => `/assets/${f}?v=${ASSETS[f].v}`;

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
  if (bearerOf(req)) return; // gọi bằng mã kết nối: không dùng cookie nên không bị CSRF
  if (req.headers['x-requested-with'] !== 'admin') throw new HttpError(403, 'Yêu cầu không hợp lệ');
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === host; } catch {}
    if (!ok) throw new HttpError(403, 'Yêu cầu không hợp lệ');
  }
}

const bearerOf = (req) => String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i)?.[1];
// allowToken: cho phép Claude Code gọi bằng mã kết nối (chỉ những việc liên quan viết bài)
async function requireUser(req, allowToken = false) {
  const bearer = bearerOf(req);
  if (bearer) {
    if (!allowToken) throw new HttpError(403, 'Mã kết nối Claude Code không dùng được cho việc này');
    const u = await auth.getTokenUser(bearer);
    if (!u) throw new HttpError(401, 'Mã kết nối không đúng hoặc đã được tạo mã mới');
    return u;
  }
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

// Khung HTML chung: nhúng sẵn nội dung để trang hiện ngay, Google đọc được tiêu đề/mô tả.
// o: { title, desc, head (thẻ thêm vào <head>), main (HTML dựng sẵn cho bài viết), globals ({tên: giá trị}) }
function renderShell(c, o) {
  // Google Tag Manager: chỉ nhúng khi admin nhập mã hợp lệ; không chạy trong khung xem trước của admin
  const gtm = String(c.seo?.gtmId || '').trim().toUpperCase();
  const gtmTag = /^GTM-[A-Z0-9]{4,12}$/.test(gtm) ? `<script>if(!/[?&]preview/.test(location.search)){(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${gtm}');}</script>
` : '';
  const globals = Object.entries({ __CONTENT__: c, ...(o.globals || {}) }).map(([k, v]) => `window.${k}=${jsonForScript(v)}`).join(';');
  let html = PAGES.index
    .replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${gtmTag}`)
    .replace('<title>Loading…</title>', `<title>${escHtml(o.title)}</title>`)
    .replace('<meta name="description" content="">', `<meta name="description" content="${escHtml(o.desc)}">`)
    .replace('</head>', `${o.head || ''}<script>${globals}</script>\n</head>`);
  if (o.main) html = html.replace('<div id="app"></div>', `<div id="app"></div>\n<main id="ssr-blog">${o.main}</main>`);
  return html;
}

async function renderIndex(slug) {
  const c = await getContent();
  const page = slug ? (c.pages?.items || []).find((x) => x.slug === slug) : null;
  if (slug && !page) return null;
  const site = String(c.seo?.siteName || '').trim();
  // Trang chủ: lấy bài mới nhất cho khối "Tin tức" (bỏ bài chế độ quảng cáo)
  let news = [];
  if (!page && !c.news?.hidden) {
    const n = Math.min(12, Math.max(1, parseInt(c.news?.count, 10) || 3));
    news = (await db.pool.query(`SELECT slug, title, excerpt, cover, category, published_at FROM posts WHERE ${PUBLIC} AND NOT ad_mode ORDER BY published_at DESC LIMIT $1`, [n])).rows;
  }
  return renderShell(c, {
    title: page ? (site ? `${page.title} | ${site}` : page.title) : c.seo?.title,
    desc: page ? page.subtitle : c.seo?.description,
    globals: page ? { __PAGE__: slug } : { __NEWS__: news },
  });
}

/* ---------- Bài viết (/kien-thuc) ---------- */
const PER_PAGE = 12;
const PUBLIC = `status = 'published' AND published_at <= now()`;
const CARD_COLS = 'id, slug, title, excerpt, cover, category, featured, published_at, updated_at';
const baseUrl = (req) => `${isHttps(req) ? 'https' : 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
const absUrl = (req, u) => (!u ? '' : /^https?:/i.test(u) ? u : baseUrl(req) + u);
const blogSettings = (c) => ({ ...(c.blog || {}), categories: (c.blog?.categories || []).filter((x) => x.slug && x.name) });
const ldJson = (o) => `<script type="application/ld+json">${jsonForScript(o)}</script>\n`;

function socialTags(req, { title, desc, image, url, type = 'website', noindex, extra = '' }) {
  const img = absUrl(req, /^\/img\/\d+$/.test(image || '') ? `${image}?w=1200` : image);
  return [
    `<link rel="canonical" href="${escHtml(url)}">`,
    noindex ? '<meta name="robots" content="noindex, follow">' : '',
    `<meta property="og:type" content="${type}">`,
    `<meta property="og:title" content="${escHtml(title)}">`,
    `<meta property="og:description" content="${escHtml(desc)}">`,
    `<meta property="og:url" content="${escHtml(url)}">`,
    img ? `<meta property="og:image" content="${escHtml(img)}">` : '',
    `<meta name="twitter:card" content="${img ? 'summary_large_image' : 'summary'}">`,
    `<link rel="stylesheet" href="${asset('blog.css')}">`,
    extra,
  ].filter(Boolean).join('\n') + '\n';
}

async function renderBlogHub(req, url, category) {
  const c = await getContent();
  const b = blogSettings(c);
  const cat = category ? b.categories.find((x) => x.slug === category) : null;
  if (category && !cat) return null;
  const pageNo = Math.max(1, Math.min(500, parseInt(url.searchParams.get('trang'), 10) || 1));
  const where = `${PUBLIC} AND NOT ad_mode${cat ? ' AND category = $1' : ''}`;
  const args = cat ? [cat.slug] : [];
  const total = +(await db.pool.query(`SELECT count(*) FROM posts WHERE ${where}`, args)).rows[0].count;
  const { rows } = await db.pool.query(
    `SELECT ${CARD_COLS} FROM posts WHERE ${where} ORDER BY featured DESC, published_at DESC LIMIT ${PER_PAGE} OFFSET ${(pageNo - 1) * PER_PAGE}`, args);
  const site = String(c.seo?.siteName || '').trim();
  const name = cat ? cat.name : b.title || 'Kiến thức';
  const title = `${name}${pageNo > 1 ? ` - Trang ${pageNo}` : ''}${site ? ` | ${site}` : ''}`;
  const desc = (cat ? cat.desc : b.intro) || c.seo?.description || '';
  const path = `${blog.BASE}${cat ? `/chu-de/${cat.slug}` : ''}${pageNo > 1 ? `?trang=${pageNo}` : ''}`;
  const crumbs = [{ name: 'Trang chủ', url: '/' }, { name: b.shortTitle || 'Kiến thức', url: blog.BASE }, ...(cat ? [{ name: cat.name, url: `${blog.BASE}/chu-de/${cat.slug}` }] : [])];
  return renderShell(c, {
    title, desc,
    head: socialTags(req, { title, desc, image: rows[0]?.cover, url: baseUrl(req) + path, extra: ldJson(breadcrumbLd(req, crumbs)) }),
    main: blog.renderHub({ blog: b, posts: rows, category: cat?.slug, page: pageNo, pages: Math.max(1, Math.ceil(total / PER_PAGE)) }),
    globals: { __BLOG__: { type: 'hub', category: cat?.slug || '' } },
  });
}

const breadcrumbLd = (req, items) => ({
  '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x.name, item: baseUrl(req) + x.url })),
});

async function renderBlogPost(req, slug, asAdmin) {
  const c = await getContent();
  const b = blogSettings(c);
  // Người đã đăng nhập xem được bài nháp / hẹn giờ (không cho Google)
  const { rows } = await db.pool.query(`SELECT * FROM posts WHERE slug = $1${asAdmin ? '' : ` AND ${PUBLIC}`}`, [slug]);
  const post = rows[0];
  if (!post) return null;
  const isPublic = post.status === 'published' && new Date(post.published_at) <= new Date();
  const related = post.ad_mode ? [] : (await db.pool.query(
    `SELECT ${CARD_COLS} FROM posts WHERE ${PUBLIC} AND NOT ad_mode AND id <> $1 ORDER BY (category = $2) DESC, published_at DESC LIMIT 3`,
    [post.id, post.category])).rows;
  const site = String(c.seo?.siteName || '').trim();
  const title = post.seo_title || (site ? `${post.title} | ${site}` : post.title);
  const desc = post.seo_desc || post.excerpt || '';
  const url = `${baseUrl(req)}${blog.BASE}/${post.slug}`;
  const cat = b.categories.find((x) => x.slug === post.category);
  const r = blog.renderBlocks(post.blocks);
  const ld = [{
    '@context': 'https://schema.org', '@type': 'Article',
    headline: post.title.slice(0, 110), description: desc,
    image: post.cover ? [absUrl(req, /^\/img\//.test(post.cover) ? `${post.cover}?w=1200` : post.cover)] : undefined,
    datePublished: post.published_at || post.created_at, dateModified: post.updated_at,
    author: post.author ? { '@type': 'Person', name: post.author } : { '@type': 'Organization', name: site || 'Carbontech' },
    publisher: { '@type': 'Organization', name: site || 'Carbontech' },
    mainEntityOfPage: url,
  }, breadcrumbLd(req, [{ name: 'Trang chủ', url: '/' }, { name: b.shortTitle || 'Kiến thức', url: blog.BASE },
    ...(cat ? [{ name: cat.name, url: `${blog.BASE}/chu-de/${cat.slug}` }] : []), { name: post.title, url: `${blog.BASE}/${post.slug}` }])];
  if (r.faq.length) ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: r.faq.map((x) => ({ '@type': 'Question', name: x.q, acceptedAnswer: { '@type': 'Answer', text: x.a } })) });
  return renderShell(c, {
    title, desc,
    head: socialTags(req, { title, desc, image: post.cover, url, type: 'article', noindex: post.ad_mode || !isPublic,
      extra: ld.map(ldJson).join('') + (post.published_at ? `<meta property="article:published_time" content="${new Date(post.published_at).toISOString()}">` : '') }),
    main: blog.renderArticle(post, { blog: b, related, url, phone: c.quote?.phone }),
    globals: { __BLOG__: { type: 'post', slug: post.slug, category: post.category, adMode: post.ad_mode, title: post.title } },
  });
}

async function renderSitemap(req) {
  const c = await getContent();
  const b = blogSettings(c);
  const base = baseUrl(req);
  const { rows } = await db.pool.query(`SELECT slug, category, updated_at FROM posts WHERE ${PUBLIC} AND NOT ad_mode ORDER BY published_at DESC LIMIT 5000`);
  const used = new Set(rows.map((r) => r.category));
  const urls = [
    { loc: '/' },
    ...(c.pages?.items || []).filter((p) => p.slug).map((p) => ({ loc: `/p/${p.slug}` })),
    ...(rows.length ? [{ loc: blog.BASE }] : []),
    ...b.categories.filter((x) => used.has(x.slug)).map((x) => ({ loc: `${blog.BASE}/chu-de/${x.slug}` })),
    ...rows.map((r) => ({ loc: `${blog.BASE}/${r.slug}`, lastmod: new Date(r.updated_at).toISOString() })),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) =>
    `  <url><loc>${escHtml(base + u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>\n`;
}

/* ---------- Lưu bài viết: kiểm tra + làm sạch mọi trường ---------- */
const S = (v, n) => String(v ?? '').trim().slice(0, n);
const N = (v) => (Number.isFinite(+v) && +v > 0 ? Math.round(+v) : undefined);
function cleanBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  const html = (v, n = 20000) => blog.sanitizeInline(String(v ?? '').slice(0, n));
  return blocks.slice(0, 400).map((b) => {
    if (!b || typeof b !== 'object') return null;
    switch (b.type) {
      case 'h2': case 'h3': return { type: b.type, text: S(b.text, 300) };
      case 'p': return { type: 'p', html: html(b.html) };
      case 'img': return { type: 'img', src: blog.safeSrc(b.src), alt: S(b.alt, 200), caption: S(b.caption, 400),
        size: ['full', 'medium', 'small'].includes(b.size) ? b.size : 'full', link: blog.safeHref(S(b.link, 500)), width: N(b.width), height: N(b.height), note: S(b.note, 200) };
      case 'gallery': return { type: 'gallery', caption: S(b.caption, 400),
        images: (Array.isArray(b.images) ? b.images : []).slice(0, 12).map((x) => ({ src: blog.safeSrc(x?.src), alt: S(x?.alt, 200), width: N(x?.width), height: N(x?.height) })).filter((x) => x.src) };
      case 'list': return { type: 'list', style: ['ul', 'ol', 'check'].includes(b.style) ? b.style : 'ul', items: (Array.isArray(b.items) ? b.items : []).slice(0, 100).map((x) => html(x, 3000)) };
      case 'table': return { type: 'table', header: b.header !== false, caption: S(b.caption, 300),
        rows: (Array.isArray(b.rows) ? b.rows : []).slice(0, 80).map((r) => (Array.isArray(r) ? r : []).slice(0, 10).map((x) => html(x, 1000))) };
      case 'note': return { type: 'note', tone: ['info', 'tip', 'warn'].includes(b.tone) ? b.tone : 'info', title: S(b.title, 200), html: html(b.html, 5000) };
      case 'quote': return { type: 'quote', html: html(b.html, 3000), cite: S(b.cite, 200) };
      case 'cta': return { type: 'cta', title: S(b.title, 200), text: S(b.text, 800), label: S(b.label, 80), href: blog.safeHref(S(b.href, 500)) };
      case 'product': return { type: 'product', title: S(b.title, 200), badge: S(b.badge, 40), specs: S(b.specs, 3000), image: blog.safeSrc(b.image), label: S(b.label, 80), href: blog.safeHref(S(b.href, 500)) };
      case 'faq': return { type: 'faq', title: S(b.title, 200),
        items: (Array.isArray(b.items) ? b.items : []).slice(0, 40).map((x) => ({ q: S(x?.q, 400), a: S(x?.a, 4000) })) };
      case 'form': return { type: 'form', title: S(b.title, 200), text: S(b.text, 600) };
      case 'divider': return { type: 'divider' };
      default: return null;
    }
  }).filter(Boolean);
}

async function savePost(body, user, id) {
  const title = S(body.title, 200);
  let slug = blog.slugify(S(body.slug, 120) || title) || `bai-viet-${Date.now()}`;
  if (slug === 'chu-de') slug = 'chu-de-bai-viet';
  const status = body.status === 'published' ? 'published' : 'draft';
  let publishedAt = body.published_at ? new Date(body.published_at) : null;
  if (publishedAt && isNaN(publishedAt)) publishedAt = null;
  if (status === 'published' && !publishedAt) publishedAt = new Date();
  // Đường dẫn trùng: bài mới thì tự thêm -2, -3…; bài cũ thì báo lỗi
  const taken = async (s) => (await db.pool.query('SELECT 1 FROM posts WHERE slug = $1 AND id <> $2', [s, id || 0])).rows.length > 0;
  if (await taken(slug)) {
    if (id) throw new HttpError(400, `Đường dẫn "${slug}" đã có bài khác dùng, hãy đổi đường dẫn`);
    let i = 2;
    while (await taken(`${slug}-${i}`)) i++;
    slug = `${slug}-${i}`;
  }
  const v = [slug, title, S(body.excerpt, 500), blog.safeSrc(body.cover), S(body.category, 80),
    String(body.tags ?? '').split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 12).join(', '),
    S(body.author, 100), S(body.reviewer, 150), S(body.seo_title, 120), S(body.seo_desc, 320),
    JSON.stringify(cleanBlocks(body.blocks)), !!body.ad_mode, !!body.featured, status, publishedAt, user.id];
  if (id) {
    const { rows } = await db.pool.query(
      `UPDATE posts SET slug=$1, title=$2, excerpt=$3, cover=$4, category=$5, tags=$6, author=$7, reviewer=$8, seo_title=$9, seo_desc=$10,
        blocks=$11, ad_mode=$12, featured=$13, status=$14, published_at=$15, updated_by=$16, updated_at=now() WHERE id=$17 RETURNING *`, [...v, id]);
    if (!rows[0]) throw new HttpError(404, 'Không tìm thấy bài viết');
    return rows[0];
  }
  const { rows } = await db.pool.query(
    `INSERT INTO posts (slug, title, excerpt, cover, category, tags, author, reviewer, seo_title, seo_desc, blocks, ad_mode, featured, status, published_at, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, v);
  return rows[0];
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

async function saveImage(buf, name, user) {
  if (!buf.length) throw new HttpError(400, 'File rỗng');
  const mime = detectImage(buf);
  if (!mime) throw new HttpError(400, 'Chỉ nhận ảnh JPG, PNG, WebP, GIF, AVIF, SVG');
  // Lưu kích thước gốc (đã xoay theo EXIF) để trang bài viết giữ chỗ đúng tỉ lệ
  let width = null, height = null;
  if (sharp && mime !== 'image/svg+xml') {
    try {
      const m = await sharp(buf).metadata();
      const rotated = m.orientation >= 5;
      width = (rotated ? m.height : m.width) || null;
      height = (rotated ? m.width : m.height) || null;
    } catch {}
  }
  const { rows } = await db.pool.query(
    'INSERT INTO images (filename, mime, size, data, uploaded_by, width, height) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [String(name || 'image').slice(0, 120), mime, buf.length, buf, user.id, width, height]
  );
  return { url: `/img/${rows[0].id}`, width, height };
}

async function uploadImage(req, user) {
  const buf = await readBody(req, MAX_IMAGE);
  let name = 'image';
  try { name = decodeURIComponent(req.headers['x-filename'] || 'image'); } catch {}
  return saveImage(buf, name, user);
}

/* ---------- Nhập ảnh từ link (khi dán bài từ Google Docs) ---------- */
// Chặn truy cập vào mạng nội bộ của server (SSRF): chỉ https, chỉ IP công khai, theo dõi từng lần chuyển hướng
function isPrivateIp(ip) {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
    return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19));
}
async function importImage(rawUrl, user) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { throw new HttpError(400, 'Link ảnh không hợp lệ'); }
  for (let hop = 0; hop < 4; hop++) {
    if (u.protocol !== 'https:') throw new HttpError(400, 'Chỉ nhận link ảnh https');
    const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new HttpError(400, 'Không truy cập được địa chỉ ảnh');
    const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ImageImport/1.0)', Accept: 'image/*' } })
      .catch(() => { throw new HttpError(400, 'Không tải được ảnh từ link'); });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u); continue; }
    if (!r.ok) throw new HttpError(400, `Không tải được ảnh (mã ${r.status})`);
    if (+r.headers.get('content-length') > MAX_IMAGE) throw new HttpError(413, 'Ảnh quá lớn (tối đa 15MB)');
    const chunks = [];
    let size = 0;
    for await (const ch of r.body) {
      size += ch.length;
      if (size > MAX_IMAGE) throw new HttpError(413, 'Ảnh quá lớn (tối đa 15MB)');
      chunks.push(ch);
    }
    let name = u.pathname.split('/').pop() || 'image';
    try { name = decodeURIComponent(name); } catch {}
    return saveImage(Buffer.concat(chunks), name.slice(0, 80), user);
  }
  throw new HttpError(400, 'Link ảnh chuyển hướng quá nhiều lần');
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
  // HEAD (công cụ kiểm tra website) xử lý như GET; Node tự bỏ phần thân khi trả lời HEAD
  const p = url.pathname, m = req.method === 'HEAD' ? 'GET' : req.method;

  if (m === 'GET') {
    if (p === '/' || p === '/index.html') return send(res, 200, await renderIndex());
    const sub = p.match(/^\/p\/([a-z0-9-]{1,80})\/?$/);
    if (sub) {
      const html = await renderIndex(sub[1]);
      // Không có trang: vẫn trả giao diện (hiện "Không tìm thấy trang") kèm mã 404
      return send(res, html ? 200 : 404, html || (await renderIndex()).replace('</head>', '<script>window.__PAGE__="404"</script></head>'));
    }
    // Bài viết
    if (p === '/tin-tuc' || p === '/tin-tuc/') return send(res, 301, '', { Location: blog.BASE });
    if (p === blog.BASE || p === `${blog.BASE}/`) return send(res, 200, await renderBlogHub(req, url));
    const bc = p.match(/^\/kien-thuc\/chu-de\/([a-z0-9-]{1,80})\/?$/);
    if (bc) {
      const html = await renderBlogHub(req, url, bc[1]);
      return html ? send(res, 200, html) : send(res, 404, await renderIndex().then((h) => h.replace('</head>', '<script>window.__PAGE__="404"</script></head>')));
    }
    const bp = p.match(/^\/kien-thuc\/([a-z0-9-]{1,120})\/?$/);
    if (bp) {
      const asAdmin = url.searchParams.has('xem-truoc') && !!(await auth.getSessionUser(getCookie(req, 'sid')));
      const html = await renderBlogPost(req, bp[1], asAdmin);
      return html ? send(res, 200, html) : send(res, 404, await renderIndex().then((h) => h.replace('</head>', '<script>window.__PAGE__="404"</script></head>')));
    }
    if (p === '/sitemap.xml') return send(res, 200, await renderSitemap(req), { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
    if (p === '/robots.txt') return send(res, 200, `User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /login\n\nSitemap: ${baseUrl(req)}/sitemap.xml\n`, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    const as = p.match(/^\/assets\/([a-z-]+\.(?:css|js))$/);
    if (as && ASSETS[as[1]]) return send(res, 200, ASSETS[as[1]].body, { 'Content-Type': ASSETS[as[1]].type, 'Cache-Control': 'public, max-age=31536000, immutable' });
    if (p === '/admin/san-pham') return (await auth.getSessionUser(getCookie(req, 'sid'))) ? send(res, 200, PAGES.products) : redirect(res, '/login');
    if (p === '/admin/bai-viet') return (await auth.getSessionUser(getCookie(req, 'sid'))) ? send(res, 200, PAGES.posts.replace('__BLOG_RENDER__', asset('blog-render.js'))) : redirect(res, '/login');
    // Khung xem trước bài viết trong trình soạn bài (nội dung gửi qua postMessage)
    if (p === '/admin/xem-truoc-bai') {
      if (!(await auth.getSessionUser(getCookie(req, 'sid')))) return redirect(res, '/login');
      const c = await getContent();
      return send(res, 200, renderShell(c, {
        title: 'Xem trước bài viết', desc: '',
        head: `<meta name="robots" content="noindex"><link rel="stylesheet" href="${asset('blog.css')}"><script src="${asset('blog-render.js')}"></script>\n`,
        main: '<div class="blog-wrap"></div>',
        globals: { __BLOG__: { type: 'post', preview: true } },
      }));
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
    if (p === '/api/posts') {
      await requireUser(req, true);
      const { rows } = await db.pool.query(
        `SELECT id, slug, title, excerpt, cover, category, ad_mode, featured, status, published_at, updated_at,
          (status = 'published' AND published_at > now()) AS scheduled FROM posts ORDER BY updated_at DESC LIMIT 1000`);
      return send(res, 200, rows);
    }
    const gp = p.match(/^\/api\/posts\/(\d+)$/);
    if (gp) {
      await requireUser(req, true);
      const { rows } = await db.pool.query('SELECT * FROM posts WHERE id = $1', [+gp[1]]);
      return rows[0] ? send(res, 200, rows[0]) : send(res, 404, { error: 'Không tìm thấy bài viết' });
    }
    if (p === '/api/ai/status') {
      const user = await requireUser(req);
      const pending = (await db.pool.query("SELECT count(*)::int AS n FROM ai_requests WHERE status = 'pending'")).rows[0].n;
      return send(res, 200, { enabled: ai.enabled(), model: ai.MODEL, token: await auth.tokenInfo(user.id), pending });
    }
    // Phiếu yêu cầu viết bài (Claude Code đọc bằng mã kết nối)
    if (p === '/api/ai/requests') {
      await requireUser(req, true);
      const all = url.searchParams.has('all');
      const { rows } = await db.pool.query(
        `SELECT r.id, r.answers, r.status, r.post_id, r.created_at, r.done_at, p.title AS post_title, p.slug AS post_slug
         FROM ai_requests r LEFT JOIN posts p ON p.id = r.post_id
         WHERE ${all ? "r.status <> 'cancelled' AND r.created_at > now() - interval '30 days'" : "r.status = 'pending'"} ORDER BY r.id LIMIT 50`);
      if (!url.searchParams.has('prompt')) return send(res, 200, rows);
      const c = await getContent();
      return send(res, 200, { system: ai.SYSTEM, schema: ai.draftSchemaFor(c),
        requests: rows.map((r) => ({ ...r, prompt: ai.draftPromptFor(r.answers, c) })) });
    }
    const aiJob = p.match(/^\/api\/ai\/jobs\/([\w-]+)$/);
    if (aiJob) {
      const user = await requireUser(req);
      const j = ai.getJob(aiJob[1], user.id);
      if (!j) return send(res, 404, { error: 'Không tìm thấy việc này (có thể server vừa khởi động lại), hãy thử lại' });
      return send(res, 200, { status: j.status, error: j.error, seconds: Math.round((Date.now() - j.created) / 1000),
        result: j.status !== 'done' ? undefined : Array.isArray(j.result) ? j.result : { id: j.result.id } });
    }
    if (p === '/api/images') {
      await requireUser(req, true);
      const { rows } = await db.pool.query('SELECT id, filename, width, height, created_at FROM images ORDER BY id DESC LIMIT 400');
      return send(res, 200, rows.map((r) => ({ ...r, url: `/img/${r.id}` })));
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

  // Mã kết nối Claude Code chỉ được: lưu bài nháp từ phiếu, đổi trạng thái phiếu, sửa bài, tải ảnh từ link
  const user = await requireUser(req, /^(POST \/api\/ai\/requests\/\d+\/draft|PATCH \/api\/ai\/requests\/\d+|PUT \/api\/posts\/\d+|POST \/api\/upload-url)$/.test(`${m} ${p}`));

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
    // Sản phẩm sửa ở trang riêng (/admin/san-pham): giữ bản đang lưu, không để trang Landing ghi đè
    const cur = await getContent();
    if (cur.products) data.products = cur.products;
    await db.saveContent(data, user.id);
    contentCache = withDefaults(data);
    return send(res, 200, { ok: true });
  }
  if (m === 'PUT' && p === '/api/products') {
    const data = await readJson(req);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.tabs)) throw new HttpError(400, 'Dữ liệu sản phẩm không hợp lệ');
    const next = { ...(await getContent()), products: data };
    await db.saveContent(next, user.id);
    contentCache = withDefaults(next);
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/upload') return send(res, 200, await uploadImage(req, user));
  if (m === 'POST' && p === '/api/upload-url') return send(res, 200, await importImage((await readJson(req)).url, user));
  // Phiếu yêu cầu viết bài cho Claude Code
  if (m === 'POST' && p === '/api/ai/requests') {
    const a = await readJson(req);
    if (!String(a?.topic || '').trim()) throw new HttpError(400, 'Hãy nhập chủ đề bài viết');
    if (JSON.stringify(a).length > 20000) throw new HttpError(400, 'Câu trả lời quá dài');
    const { rows } = await db.pool.query('INSERT INTO ai_requests (answers, created_by) VALUES ($1, $2) RETURNING id', [a, user.id]);
    return send(res, 200, rows[0]);
  }
  const aiReq = p.match(/^\/api\/ai\/requests\/(\d+)(\/draft)?$/);
  if (aiReq && m === 'POST' && aiReq[2]) {
    const r = (await db.pool.query('SELECT * FROM ai_requests WHERE id = $1', [+aiReq[1]])).rows[0];
    if (!r) throw new HttpError(404, 'Không tìm thấy phiếu yêu cầu');
    const d = await readJson(req);
    if (!d || !String(d.title || '').trim() || !Array.isArray(d.blocks) || !d.blocks.length) throw new HttpError(400, 'Bài cần có title và blocks');
    const checks = (Array.isArray(d.checks) ? d.checks : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
    const saved = await savePost(ai.toPost(d, r.answers, checks, (await getContent()).blog?.defaultAuthor || ''), user, r.post_id || undefined);
    await db.pool.query("UPDATE ai_requests SET status = 'done', post_id = $1, done_at = now() WHERE id = $2", [saved.id, r.id]);
    return send(res, 200, { id: saved.id, slug: saved.slug, title: saved.title, edit: `/admin/bai-viet#/sua/${saved.id}`, preview: `/kien-thuc/${saved.slug}?xem-truoc` });
  }
  if (aiReq && m === 'PATCH' && !aiReq[2]) {
    const { status } = await readJson(req);
    if (!['pending', 'cancelled', 'done'].includes(status)) throw new HttpError(400, 'Trạng thái không hợp lệ');
    await db.pool.query('UPDATE ai_requests SET status = $1 WHERE id = $2', [status, +aiReq[1]]);
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/ai/token') return send(res, 200, { token: await auth.createApiToken(user.id) });

  // Trợ lý viết bài (Claude)
  if (m === 'POST' && (p === '/api/ai/topics' || p === '/api/ai/draft')) {
    if (!ai.enabled()) throw new HttpError(400, 'Chưa kết nối Claude: thêm biến ANTHROPIC_API_KEY trên Railway');
    const a = await readJson(req);
    const c = await getContent();
    let jobId;
    try {
      jobId = p === '/api/ai/topics'
        ? ai.startJob(user.id, async () => ai.suggestTopics(a, c, (await db.pool.query('SELECT title FROM posts ORDER BY id DESC LIMIT 80')).rows.map((r) => r.title)))
        : (() => { if (!String(a.topic || '').trim()) throw new HttpError(400, 'Hãy nhập chủ đề bài viết'); return ai.startJob(user.id, async () => savePost(await ai.writeDraft(a, c), user)); })();
    } catch (e) { throw e instanceof HttpError ? e : new HttpError(e.status || 400, e.message); }
    return send(res, 200, { job: jobId });
  }
  if (m === 'POST' && p === '/api/posts') return send(res, 200, await savePost(await readJson(req), user));
  const post = p.match(/^\/api\/posts\/(\d+)$/);
  if (post && m === 'PUT') return send(res, 200, await savePost(await readJson(req), user, +post[1]));
  if (post && m === 'DELETE') {
    await db.pool.query('DELETE FROM posts WHERE id = $1', [+post[1]]);
    return send(res, 200, { ok: true });
  }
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
