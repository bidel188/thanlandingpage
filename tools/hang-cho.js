#!/usr/bin/env node
// Hàng chờ viết bài: Claude Code đọc phiếu yêu cầu trên website và lưu bài nháp lên.
// Cần trong file .env:  CARBONTECH_TOKEN=ct_...   (tạo ở Admin → Bài viết → ✨ Gợi ý viết bài → 🔑 Mã kết nối)
//                       CARBONTECH_URL=https://carbontech.vn   (không bắt buộc)
//
//   node tools/hang-cho.js list              Xem phiếu đang chờ (kèm cách dặn bài + khuôn JSON)
//   node tools/hang-cho.js save <id> <file>  Lưu bài (file JSON đúng khuôn) thành bài nháp, đánh dấu phiếu xong
//   node tools/hang-cho.js cancel <id>       Huỷ phiếu
//   node tools/hang-cho.js done              Xem phiếu đã xong 30 ngày gần đây
const fs = require('fs');
const path = require('path');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch {}
const BASE = (process.env.CARBONTECH_URL || 'https://carbontech.vn').replace(/\/+$/, '');
const TOKEN = process.env.CARBONTECH_TOKEN;

async function call(method, url, body) {
  if (!TOKEN) {
    console.error('Thiếu CARBONTECH_TOKEN trong file .env. Tạo mã ở Admin → Bài viết → ✨ Gợi ý viết bài → 🔑 Mã kết nối Claude Code.');
    process.exit(2);
  }
  const res = await fetch(BASE + url, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(`Lỗi ${res.status}: ${out.error || res.statusText}`); process.exit(1); }
  return out;
}

const [cmd, a1, a2] = process.argv.slice(2);
(async () => {
  if (cmd === 'list') {
    const { system, schema, requests } = await call('GET', '/api/ai/requests?prompt');
    if (!requests.length) return console.log('Không có phiếu nào đang chờ.');
    console.log(`=== ${requests.length} PHIẾU ĐANG CHỜ trên ${BASE} ===\n`);
    console.log('--- CÁCH VIẾT (áp dụng cho mọi bài) ---\n' + system + '\n');
    console.log('--- KHUÔN JSON phải lưu (JSON Schema) ---\n' + JSON.stringify(schema) + '\n');
    for (const r of requests) {
      console.log(`=============== PHIẾU #${r.id} (${new Date(r.created_at).toLocaleString('vi-VN')}) ===============`);
      console.log(r.prompt + '\n');
    }
    console.log(`Viết xong mỗi bài: lưu JSON ra file rồi chạy  node tools/hang-cho.js save <id> <file.json>`);
  } else if (cmd === 'save' && a1 && a2) {
    const draft = JSON.parse(fs.readFileSync(a2, 'utf8'));
    const r = await call('POST', `/api/ai/requests/${+a1}/draft`, draft);
    console.log(`Đã lưu bài nháp #${r.id}: ${r.title}`);
    console.log(`  Sửa bài:   ${BASE}${r.edit}`);
    console.log(`  Xem trước: ${BASE}${r.preview}`);
  } else if (cmd === 'cancel' && a1) {
    await call('PATCH', `/api/ai/requests/${+a1}`, { status: 'cancelled' });
    console.log(`Đã huỷ phiếu #${a1}`);
  } else if (cmd === 'done') {
    const rows = (await call('GET', '/api/ai/requests?all')).filter((r) => r.status === 'done');
    for (const r of rows) console.log(`#${r.id}  ${r.answers.topic}  →  bài #${r.post_id} ${r.post_title || ''}  ${BASE}/admin/bai-viet#/sua/${r.post_id}`);
    if (!rows.length) console.log('Chưa có phiếu nào xong.');
  } else {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 10).join('\n').replace(/^\/\/ ?/gm, ''));
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
