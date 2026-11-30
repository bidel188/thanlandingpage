// Trợ lý viết bài: gọi Claude (Anthropic API) để gợi ý chủ đề và viết bài nháp.
// Cần biến môi trường ANTHROPIC_API_KEY (Railway → Variables). Không có key thì tính năng tự ẩn.
const Anthropic = require('@anthropic-ai/sdk').default;

const MODEL = 'claude-opus-5-5';
const enabled = () => !!process.env.ANTHROPIC_API_KEY;
let client = null;
const getClient = () => (client ||= new Anthropic());

/* ---------- Tóm tắt thông tin doanh nghiệp từ nội dung landing ---------- */
function businessContext(c) {
  const out = [];
  const add = (label, v) => { v = String(v ?? '').replace(/\s+/g, ' ').trim(); if (v) out.push(`${label}: ${v}`); };
  add('Tên thương hiệu', c.seo?.siteName);
  add('Mô tả website', c.seo?.description);
  add('Tiêu đề trang chủ', c.hero?.title);
  add('Giới thiệu', [c.hero?.subtitle, c.hero?.points].filter(Boolean).join(' | '));
  (c.usp?.items || []).forEach((x) => add('Điểm mạnh', [x.title, x.text].filter(Boolean).join(' – ')));
  (c.industries?.tabs || []).forEach((t) => add(`Ngành ${t.name}`, [t.heading, t.text, (t.features || []).map((f) => f.text).join(', '), t.products && `Sản phẩm: ${t.products}`].filter(Boolean).join(' | ')));
  (c.capabilities?.cards || c.capabilities?.items || []).forEach((x) => add('Năng lực', [x.title, x.text].filter(Boolean).join(' – ')));
  (c.faq?.items || []).forEach((x) => add('Hỏi đáp', `${x.q || x.question || ''} → ${x.a || x.answer || ''}`));
  add('Ứng dụng nhận tư vấn', String(c.quote?.applications || '').split('\n').join(', '));
  add('Số điện thoại', c.quote?.phone);
  return out.join('\n').slice(0, 9000);
}

/* ---------- Khuôn dữ liệu Claude phải trả về (structured outputs) ---------- */
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const str = { type: 'string' };
const lit = (v) => ({ type: 'string', enum: [v] });

const BLOCK = {
  anyOf: [
    obj({ type: lit('h2'), text: str }),
    obj({ type: lit('h3'), text: str }),
    obj({ type: lit('p'), html: str }),
    obj({ type: lit('list'), style: { type: 'string', enum: ['ul', 'ol', 'check'] }, items: { type: 'array', items: str } }),
    obj({ type: lit('table'), caption: str, rows: { type: 'array', items: { type: 'array', items: str } } }),
    obj({ type: lit('note'), tone: { type: 'string', enum: ['tip', 'info', 'warn'] }, title: str, html: str }),
    obj({ type: lit('img'), alt: str, caption: str }),
    obj({ type: lit('cta'), title: str, text: str, label: str }),
    obj({ type: lit('faq'), title: str, items: { type: 'array', items: obj({ q: str, a: str }) } }),
    obj({ type: lit('form'), title: str, text: str }),
  ],
};
const draftSchema = (catSlugs) => obj({
  title: str, excerpt: str,
  category: catSlugs.length ? { type: 'string', enum: catSlugs } : str,
  tags: str, seo_title: str, seo_desc: str,
  checks: { type: 'array', items: str },
  blocks: { type: 'array', items: BLOCK },
});
const topicsSchema = (catSlugs) => obj({
  topics: { type: 'array', items: obj({
    title: str, keyword: str, angle: str,
    category: catSlugs.length ? { type: 'string', enum: catSlugs } : str,
    goal: { type: 'string', enum: ['seo', 'ads'] },
  }) },
});

const SYSTEM = `Bạn là biên tập viên nội dung B2B cho một doanh nghiệp Việt Nam bán than hoạt tính công nghiệp.
Bạn viết bằng tiếng Việt chuẩn, có dấu, câu ngắn, rõ ràng, đúng thuật ngữ kỹ thuật. Người đọc là kỹ sư, chủ nhà máy, phòng mua hàng.

Về độ chính xác — quan trọng nhất:
- Kiến thức kỹ thuật phổ biến về than hoạt tính (cơ chế hấp phụ, chỉ số iod, kích thước hạt, cách chọn, cách hoàn nguyên…) thì được viết.
- Thông tin riêng của doanh nghiệp (giá, chứng nhận, tên khách hàng, dự án, số năm hoạt động, năng lực kho, cam kết giao hàng) CHỈ được dùng khi có trong phần "Thông tin doanh nghiệp" hoặc "Ghi chú của người viết". Không bịa.
- Con số cụ thể nào bạn không chắc, hoặc nên được doanh nghiệp xác nhận, hãy liệt kê vào "checks" (mỗi mục một câu ngắn, nói rõ cần kiểm tra gì).

Định dạng bài (mảng "blocks"):
- Mở bài 1–2 đoạn "p" trả lời ngay câu hỏi chính của người đọc, rồi chia phần bằng "h2", phần con bằng "h3".
- "p".html và các ô bảng/danh sách chỉ được dùng thẻ <strong>, <em>, <br>. Không dùng thẻ khác, không markdown.
- Bảng: hàng đầu tiên là tiêu đề cột.
- "img": gợi ý vị trí đặt ảnh minh hoạ (alt mô tả ảnh nên chụp/chọn, caption là chú thích). Đặt 1–3 ảnh ở chỗ hợp lý.
- "note" để nêu mẹo hoặc lưu ý quan trọng. "faq" đặt gần cuối bài. "cta" và "form" để kêu gọi báo giá.
- Không lặp lại tiêu đề bài trong blocks.

SEO: seo_title ≤ 60 ký tự chứa từ khoá chính; seo_desc 140–160 ký tự; excerpt 1–2 câu; tags là 3–6 từ khoá cách nhau bằng dấu phẩy.`;

/* ---------- Gọi Claude, trả về JSON đã kiểm khuôn ---------- */
async function callClaude({ prompt, schema, effort, maxTokens }) {
  let msg;
  try {
    const stream = getClient().beta.messages.stream({
      model: MODEL,
      max_tokens: maxTokens,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',            // nếu Claude từ chối vì bộ lọc an toàn, server tự chạy lại bằng mô hình dự phòng
      output_config: { effort, format: { type: 'json_schema', schema } },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    });
    msg = await stream.finalMessage();
  } catch (e) {
    throw new Error(friendlyError(e));
  }
  if (msg.stop_reason === 'refusal') throw new Error('Claude từ chối viết nội dung này. Thử diễn đạt chủ đề khác đi.');
  if (msg.stop_reason === 'max_tokens') throw new Error('Bài quá dài, bị cắt giữa chừng. Hãy chọn độ dài ngắn hơn rồi thử lại.');
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); } catch { throw new Error('Claude trả kết quả không đọc được, hãy thử lại.'); }
}

function friendlyError(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'Khoá ANTHROPIC_API_KEY không đúng hoặc đã bị thu hồi.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'Khoá API không có quyền dùng mô hình này.';
  if (e instanceof Anthropic.RateLimitError) return 'Đang gọi Claude quá nhiều, đợi 1 phút rồi thử lại.';
  if (e instanceof Anthropic.BadRequestError) return /credit|billing|balance/i.test(e.message)
    ? 'Tài khoản Anthropic hết tiền — nạp thêm ở console.anthropic.com → Billing.' : `Yêu cầu không hợp lệ: ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) return 'Không kết nối được tới Claude, thử lại sau.';
  if (e instanceof Anthropic.APIError) return `Claude đang lỗi (${e.status}), thử lại sau.`;
  return e.message || 'Lỗi không xác định';
}

/* ---------- Câu trả lời của người dùng → lời nhắn cho Claude ---------- */
const S = (v, n = 1500) => String(v ?? '').trim().slice(0, n);
const LENGTHS = { short: 'khoảng 700–900 chữ', medium: 'khoảng 1.300–1.700 chữ', long: 'khoảng 2.200–2.800 chữ' };
const TONES = { expert: 'chuyên gia kỹ thuật, chặt chẽ, nhiều số liệu', friendly: 'dễ hiểu, gần gũi, giải thích như nói chuyện', sales: 'thuyết phục, tập trung lợi ích và lý do nên mua' };
const GOALS = {
  seo: 'Lên top Google: bám sát ý định tìm kiếm, trả lời đầy đủ, có FAQ, ít bán hàng (chỉ 1 CTA cuối bài).',
  ads: 'Trang đích chạy quảng cáo: người đọc đã có nhu cầu — vào thẳng vấn đề, nêu lợi ích, bằng chứng, có form báo giá ở giữa bài và CTA cuối bài.',
  care: 'Chăm sóc khách hàng cũ: hướng dẫn sử dụng, bảo trì, thay than đúng lúc; giọng hỗ trợ, nhẹ nhàng gợi ý đặt hàng lại.',
};
const EXTRAS = { faq: 'Có phần FAQ 4–6 câu.', table: 'Có ít nhất 1 bảng so sánh hoặc bảng thông số.', form: 'Chèn 1 khối "form" báo giá ở khoảng giữa bài.', cta: 'Kết bài bằng 1 khối "cta".', images: 'Gợi ý 2–3 vị trí ảnh minh hoạ.' };

function draftPrompt(a, ctx, cats) {
  return `Thông tin doanh nghiệp (lấy từ website):
${ctx || '(chưa có)'}

Chuyên mục có sẵn: ${cats.map((c) => `${c.slug} = ${c.name}`).join('; ') || '(chưa có)'}

Hãy viết một bài viết hoàn chỉnh theo yêu cầu sau:
- Chủ đề: ${S(a.topic, 400)}
- Từ khoá chính muốn lên Google: ${S(a.keyword, 200) || '(tự chọn theo chủ đề)'}
- Người đọc: ${S(a.audience, 400) || '(khách hàng doanh nghiệp nói chung)'}
- Mục đích: ${GOALS[a.goal] || GOALS.seo}
- Sản phẩm / dịch vụ muốn nhắc tới: ${S(a.product, 800) || '(không bắt buộc)'}
- Độ dài: ${LENGTHS[a.length] || LENGTHS.medium}
- Giọng văn: ${TONES[a.tone] || TONES.friendly}
- Yêu cầu thêm: ${(a.extras || []).map((x) => EXTRAS[x]).filter(Boolean).join(' ') || 'không'}
${a.category ? `- Chuyên mục: ${S(a.category, 80)}` : '- Chuyên mục: chọn cái phù hợp nhất'}
- Ghi chú của người viết (thông tin thật, ưu tiên dùng): ${S(a.notes, 3000) || '(không có)'}`;
}

function topicsPrompt(a, ctx, cats, existing) {
  return `Thông tin doanh nghiệp (lấy từ website):
${ctx || '(chưa có)'}

Chuyên mục có sẵn: ${cats.map((c) => `${c.slug} = ${c.name}`).join('; ') || '(chưa có)'}
Bài đã có (đừng trùng): ${existing.join(' | ') || '(chưa có bài nào)'}

Gợi ý 6 chủ đề bài viết mới mà khách hàng tiềm năng hay tìm trên Google, ưu tiên chủ đề dễ ra đơn hàng.
${a.audience ? `Người đọc mục tiêu: ${S(a.audience, 400)}.` : ''} ${a.goal === 'ads' ? 'Ưu tiên chủ đề dùng làm trang đích quảng cáo (goal = ads).' : ''} ${a.hint ? `Gợi ý thêm từ người dùng: ${S(a.hint, 400)}.` : ''}
Mỗi chủ đề: title là tiêu đề bài hấp dẫn; keyword là từ khoá chính tiếng Việt người ta thật sự gõ; angle là 1 câu nói bài sẽ giải quyết điều gì; goal là seo hoặc ads.`;
}

/* ---------- Việc chạy nền (tránh Cloudflare cắt kết nối sau 100 giây) ---------- */
const jobs = new Map();
const JOB_TTL = 60 * 60 * 1000;
function startJob(userId, run) {
  for (const [id, j] of jobs) if (Date.now() - j.created > JOB_TTL) jobs.delete(id);
  if ([...jobs.values()].some((j) => j.userId === userId && j.status === 'running')) throw Object.assign(new Error('Đang có một bài đang viết, đợi xong rồi làm tiếp'), { status: 429 });
  if ([...jobs.values()].filter((j) => j.status === 'running').length >= 3) throw Object.assign(new Error('Hệ thống đang bận, thử lại sau ít phút'), { status: 429 });
  const id = require('crypto').randomBytes(9).toString('base64url');
  const job = { id, userId, status: 'running', created: Date.now() };
  jobs.set(id, job);
  run().then((result) => Object.assign(job, { status: 'done', result }))
    .catch((e) => Object.assign(job, { status: 'error', error: e.message }));
  return id;
}
const getJob = (id, userId) => { const j = jobs.get(id); return j && j.userId === userId ? j : null; };

/* ---------- Kết quả của Claude → khối bài viết của trình soạn ---------- */
function toPost(d, a, checks, author = '') {
  const blocks = [];
  if (checks.length) blocks.push({ type: 'note', tone: 'warn', title: '🔎 Cần kiểm tra trước khi đăng (xoá ô này sau khi kiểm xong)',
    html: checks.map((x) => `• ${x}`).join('<br>') });
  for (const b of d.blocks || []) {
    if (b.type === 'img') blocks.push({ type: 'img', src: '', alt: b.alt, caption: b.caption, size: 'full', link: '', note: `Gợi ý ảnh: ${b.alt} — kéo thả ảnh vào ô này` });
    else if (b.type === 'table') blocks.push({ type: 'table', header: true, caption: b.caption, rows: b.rows });
    else if (b.type === 'cta' || b.type === 'form') blocks.push({ ...b, ...(b.type === 'cta' ? { href: '#bao-gia' } : {}) });
    else blocks.push(b);
  }
  return {
    title: d.title, excerpt: d.excerpt, category: d.category, tags: d.tags, author,
    seo_title: d.seo_title, seo_desc: d.seo_desc, ad_mode: a.goal === 'ads', status: 'draft', blocks,
  };
}

const catsOf = (content) => (content.blog?.categories || []).filter((c) => c.slug && c.name);
// Dùng chung cho cả 2 cách: gọi API trực tiếp, hoặc Claude Code đọc phiếu yêu cầu
const draftPromptFor = (a, content) => draftPrompt(a, businessContext(content), catsOf(content));
const draftSchemaFor = (content) => draftSchema(catsOf(content).map((c) => c.slug));

async function writeDraft(a, content) {
  const d = await callClaude({ prompt: draftPromptFor(a, content), schema: draftSchemaFor(content), effort: 'high', maxTokens: 32000 });
  return toPost(d, a, (d.checks || []).filter(Boolean).slice(0, 12), content.blog?.defaultAuthor || '');
}

async function suggestTopics(a, content, existing) {
  const cats = (content.blog?.categories || []).filter((c) => c.slug && c.name);
  const d = await callClaude({
    prompt: topicsPrompt(a, businessContext(content), cats, existing),
    schema: topicsSchema(cats.map((c) => c.slug)),
    effort: 'medium', maxTokens: 16000,
  });
  return (d.topics || []).slice(0, 8);
}

module.exports = { enabled, startJob, getJob, writeDraft, suggestTopics, toPost, draftPromptFor, draftSchemaFor, SYSTEM, MODEL };
