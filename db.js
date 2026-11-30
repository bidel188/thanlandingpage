// Kết nối PostgreSQL + tạo bảng khi khởi động
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('\n  Thiếu biến DATABASE_URL (chuỗi kết nối PostgreSQL). Xem .env.example\n');
  process.exit(1);
}

// Mạng nội bộ Railway / máy local không cần SSL; kết nối qua Internet thì bật SSL
const noSsl = process.env.PGSSLMODE === 'disable' || /@(localhost|127\.0\.0\.1|[^/]*\.railway\.internal)[:/]/.test(url);
const pool = new Pool({ connectionString: url, ssl: noSsl ? false : { rejectUnauthorized: false }, max: 5 });

const KEEP_VERSIONS = 30;

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS images (
      id SERIAL PRIMARY KEY,
      filename TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      data BYTEA NOT NULL,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      need TEXT NOT NULL DEFAULT '',
      page TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      done BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Bổ sung cho Google Ads: ứng dụng, sản lượng, nguồn (gclid/utm) của khách
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS application TEXT NOT NULL DEFAULT '';
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS volume TEXT NOT NULL DEFAULT '';
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';
    -- Kích thước ảnh (để trang bài viết không bị giật khi ảnh tải)
    ALTER TABLE images ADD COLUMN IF NOT EXISTS width INTEGER;
    ALTER TABLE images ADD COLUMN IF NOT EXISTS height INTEGER;
    -- Bài viết (/kien-thuc). blocks: nội dung dạng khối (đoạn văn, ảnh, bảng…)
    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      excerpt TEXT NOT NULL DEFAULT '',
      cover TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      reviewer TEXT NOT NULL DEFAULT '',
      seo_title TEXT NOT NULL DEFAULT '',
      seo_desc TEXT NOT NULL DEFAULT '',
      blocks JSONB NOT NULL DEFAULT '[]',
      ad_mode BOOLEAN NOT NULL DEFAULT false,
      featured BOOLEAN NOT NULL DEFAULT false,
      status TEXT NOT NULL DEFAULT 'draft',
      published_at TIMESTAMPTZ,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS posts_public_idx ON posts (status, published_at DESC);
    CREATE TABLE IF NOT EXISTS ai_requests (
      id SERIAL PRIMARY KEY,
      answers JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      done_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS api_tokens (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS content_versions (
      id SERIAL PRIMARY KEY,
      data JSONB NOT NULL,
      saved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // Lần đầu: nạp nội dung mặc định từ content.json
  const { rows } = await pool.query('SELECT 1 FROM content_versions LIMIT 1');
  if (!rows.length) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'content.json'), 'utf8'));
    await pool.query('INSERT INTO content_versions (data) VALUES ($1)', [seed]);
    console.log('  Đã nạp nội dung mặc định từ content.json');
  }

  // Lần đầu có bảng bài viết: thêm vài bài mẫu ở trạng thái Nháp để xem cách trình bày
  const posts = await pool.query('SELECT 1 FROM posts LIMIT 1');
  const sampleFile = path.join(__dirname, 'sample-posts.json');
  if (!posts.rows.length && fs.existsSync(sampleFile)) {
    const samples = JSON.parse(fs.readFileSync(sampleFile, 'utf8'));
    for (const p of samples) {
      await pool.query(
        `INSERT INTO posts (slug, title, excerpt, cover, category, tags, author, reviewer, seo_title, seo_desc, blocks, ad_mode, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'draft') ON CONFLICT (slug) DO NOTHING`,
        [p.slug, p.title, p.excerpt || '', p.cover || '', p.category || '', p.tags || '', p.author || '', p.reviewer || '',
          p.seo_title || '', p.seo_desc || '', JSON.stringify(p.blocks || []), !!p.ad_mode]
      );
    }
    console.log(`  Đã thêm ${samples.length} bài viết mẫu (Nháp)`);
  }
}

async function getContent() {
  const { rows } = await pool.query('SELECT data FROM content_versions ORDER BY id DESC LIMIT 1');
  return rows[0]?.data;
}

// Mỗi lần lưu là một phiên bản mới; giữ lại 30 bản gần nhất để khôi phục khi cần
async function saveContent(data, userId) {
  await pool.query('INSERT INTO content_versions (data, saved_by) VALUES ($1, $2)', [data, userId]);
  await pool.query(
    'DELETE FROM content_versions WHERE id NOT IN (SELECT id FROM content_versions ORDER BY id DESC LIMIT $1)',
    [KEEP_VERSIONS]
  );
}

module.exports = { pool, migrate, getContent, saveContent };
