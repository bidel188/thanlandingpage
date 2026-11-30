// Vẽ bài viết (/kien-thuc) từ dữ liệu dạng khối. Dùng chung cho server (trang thật, Google đọc được)
// và trang xem trước trong admin, để bản xem trước giống hệt trang thật.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BlogRender = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const BASE = '/kien-thuc';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const nl = (s) => esc(s).replace(/\n/g, '<br>');
  // Chữ thường: giữ nguyên thực thể HTML có sẵn (&amp; &nbsp;…), chỉ thoát ký tự nguy hiểm
  const escText = (s) => String(s).replace(/&(?!(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]{1,31});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const decodeAttr = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor" opacity=".12"/><path d="M7.5 12.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /* ---------- An toàn: chỉ giữ thẻ định dạng cơ bản, link hợp lệ ---------- */
  function safeHref(u) {
    u = String(u ?? '').trim();
    if (/^(https?:\/\/|mailto:|tel:)/i.test(u)) return u;
    if (/^\/(?!\/)/.test(u) || /^#[\w-]*$/.test(u)) return u;
    return '';
  }
  // Ảnh: ảnh đã tải lên (/img/N) hoặc link https
  const safeSrc = (u) => { u = String(u ?? '').trim(); return /^\/img\/\d+$/.test(u) || /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : ''; };

  const INLINE = { strong: 'strong', b: 'strong', em: 'em', i: 'em', u: 'u', a: 'a', br: 'br', sub: 'sub', sup: 'sup', code: 'code', mark: 'mark' };
  function sanitizeInline(html) {
    html = String(html ?? '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|template|iframe|object|noscript|svg|math|textarea|select)\b[\s\S]*?<\/\1\s*>/gi, '');
    const re = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
    const open = [];
    let out = '', last = 0, m;
    while ((m = re.exec(html))) {
      out += escText(html.slice(last, m.index));
      last = re.lastIndex;
      const t = INLINE[m[2].toLowerCase()];
      if (!t) continue;
      if (t === 'br') { out += '<br>'; continue; }
      if (m[1]) { // thẻ đóng: đóng đúng thẻ đang mở gần nhất
        const i = open.lastIndexOf(t);
        if (i >= 0) while (open.length > i) out += `</${open.pop()}>`;
        continue;
      }
      if (t === 'a') {
        const hm = m[3].match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const href = safeHref(decodeAttr(hm ? (hm[1] ?? hm[2] ?? hm[3]) : ''));
        out += href ? `<a href="${esc(href)}"${/^https?:/i.test(href) ? ' target="_blank" rel="noopener"' : ''}>` : '<a>';
      } else out += `<${t}>`;
      open.push(t);
    }
    out += escText(html.slice(last));
    while (open.length) out += `</${open.pop()}>`;
    return out.replace(/^(\s|<br>)+|(\s|<br>)+$/g, '');
  }
  const stripTags = (html) => String(html ?? '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

  function slugify(s) {
    return String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
  }

  const fmtDate = (d) => {
    if (!d) return '';
    try { return new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d)); }
    catch { return ''; }
  };

  // Ảnh có srcset: ảnh tải lên được server thu nhỏ sẵn các cỡ (WebP)
  function img(src, alt, o = {}) {
    src = safeSrc(src);
    if (!src) return '';
    const own = /^\/img\/\d+$/.test(src);
    const widths = o.widths || [400, 800, 1200];
    const main = own ? `${src}?w=${o.w || 1200}` : src;
    const ss = own ? ` srcset="${widths.map((w) => `${src}?w=${w} ${w}w`).join(', ')}" sizes="${o.sizes || '(max-width: 820px) 100vw, 760px'}"` : '';
    const dims = o.width > 0 && o.height > 0 ? ` width="${+o.width}" height="${+o.height}"` : '';
    return `<img src="${esc(main)}"${ss}${dims} alt="${esc(alt)}"${o.eager ? ' fetchpriority="high"' : ' loading="lazy"'} decoding="async">`;
  }

  const ctaAttr = (href, pos) => (href === '#bao-gia' ? ` data-cta="${pos}"` : '');
  const linkOr = (href, fallback = '#bao-gia') => safeHref(href) || fallback;

  /* ---------- Các khối nội dung ---------- */
  function renderBlocks(blocks, o = {}) {
    const toc = [], faq = [], used = new Set();
    let words = 0, hasForm = false;
    const anchor = (text) => {
      let id = slugify(text).slice(0, 60) || 'muc';
      let n = id, i = 2;
      while (used.has(n)) n = `${id}-${i++}`;
      used.add(n);
      return n;
    };
    const count = (t) => { words += String(t).split(/\s+/).filter(Boolean).length; };
    const edit = (i) => (o.preview ? ` data-block="${i}"` : '');
    const html = (Array.isArray(blocks) ? blocks : []).map((b, i) => {
      if (!b || typeof b !== 'object') return '';
      const E = edit(i);
      switch (b.type) {
        case 'h2': case 'h3': {
          const text = String(b.text ?? '').trim();
          if (!text) return '';
          const id = anchor(text);
          toc.push({ id, text, level: b.type === 'h2' ? 2 : 3 });
          count(text);
          return `<${b.type} id="${id}"${E}>${esc(text)}</${b.type}>`;
        }
        case 'p': {
          const h = sanitizeInline(b.html);
          if (!h) return '';
          count(stripTags(h));
          return `<p${E}>${h}</p>`;
        }
        case 'img': {
          const tag = img(b.src, b.alt || b.caption || '', { width: b.width, height: b.height, sizes: b.size === 'small' ? '(max-width: 820px) 60vw, 360px' : b.size === 'medium' ? '(max-width: 820px) 100vw, 560px' : undefined });
          if (!tag) return o.preview ? `<div class="b-img-missing"${E}>${esc(b.note || 'Chưa có ảnh')}</div>` : '';
          const link = safeHref(b.link);
          return `<figure class="b-img size-${['full', 'medium', 'small'].includes(b.size) ? b.size : 'full'}"${E}>
            ${link ? `<a href="${esc(link)}"${ctaAttr(link, 'image')}${/^https?:/i.test(link) ? ' target="_blank" rel="noopener"' : ''}>${tag}</a>` : tag}
            ${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}
          </figure>`;
        }
        case 'gallery': {
          const imgs = (b.images || []).map((x) => img(x.src, x.alt || '', { width: x.width, height: x.height, widths: [400, 800], w: 800, sizes: '(max-width: 820px) 50vw, 380px' })).filter(Boolean);
          if (!imgs.length) return o.preview ? `<div class="b-img-missing"${E}>Album chưa có ảnh</div>` : '';
          return `<figure class="b-gallery cols-${Math.min(imgs.length, 3)}"${E}>
            <div class="b-gallery-grid">${imgs.join('')}</div>
            ${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}
          </figure>`;
        }
        case 'list': {
          const items = (b.items || []).map(sanitizeInline).filter(Boolean);
          if (!items.length) return '';
          items.forEach((x) => count(stripTags(x)));
          const tag = b.style === 'ol' ? 'ol' : 'ul';
          return `<${tag} class="b-list${b.style === 'check' ? ' b-check' : ''}"${E}>${items.map((x) => `<li>${b.style === 'check' ? CHECK : ''}<span>${x}</span></li>`).join('')}</${tag}>`;
        }
        case 'table': {
          const rows = (b.rows || []).filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim()));
          if (!rows.length) return '';
          const cell = (c, th) => `<${th ? 'th' : 'td'}>${sanitizeInline(c)}</${th ? 'th' : 'td'}>`;
          const head = b.header !== false;
          return `<figure class="b-table"${E}><div class="b-table-scroll"><table>
            ${head ? `<thead><tr>${rows[0].map((c) => cell(c, true)).join('')}</tr></thead>` : ''}
            <tbody>${rows.slice(head ? 1 : 0).map((r) => `<tr>${r.map((c) => cell(c)).join('')}</tr>`).join('')}</tbody>
          </table></div>${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}</figure>`;
        }
        case 'note': {
          const h = sanitizeInline(b.html);
          if (!h && !b.title) return '';
          count(stripTags(h));
          const tone = ['info', 'tip', 'warn'].includes(b.tone) ? b.tone : 'info';
          return `<aside class="b-note tone-${tone}"${E}>${b.title ? `<strong>${esc(b.title)}</strong>` : ''}${h ? `<p>${h}</p>` : ''}</aside>`;
        }
        case 'quote': {
          const h = sanitizeInline(b.html);
          if (!h) return '';
          return `<blockquote class="b-quote"${E}><p>${h}</p>${b.cite ? `<cite>${esc(b.cite)}</cite>` : ''}</blockquote>`;
        }
        case 'cta': {
          const href = linkOr(b.href);
          return `<div class="b-cta"${E}>
            <div>${b.title ? `<h3>${esc(b.title)}</h3>` : ''}${b.text ? `<p>${nl(b.text)}</p>` : ''}</div>
            <a class="btn btn-accent" href="${esc(href)}"${ctaAttr(href, 'inline')}>${esc(b.label || 'Nhận báo giá')} ${ARROW}</a>
          </div>`;
        }
        case 'product': {
          const href = linkOr(b.href);
          const specs = String(b.specs ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
          return `<div class="b-product"${E}>
            ${safeSrc(b.image) ? `<div class="b-product-img">${img(b.image, b.title || '', { widths: [400, 800], w: 800, sizes: '(max-width: 820px) 100vw, 300px' })}</div>` : ''}
            <div class="b-product-body">
              ${b.badge ? `<span class="b-badge">${esc(b.badge)}</span>` : ''}
              <h3>${esc(b.title || 'Sản phẩm')}</h3>
              ${specs.length ? `<ul class="features">${specs.map((s) => `<li>${CHECK}${esc(s)}</li>`).join('')}</ul>` : ''}
              <a class="btn btn-dark" href="${esc(href)}"${ctaAttr(href, 'product')}>${esc(b.label || 'Nhận báo giá')} ${ARROW}</a>
            </div>
          </div>`;
        }
        case 'faq': {
          const items = (b.items || []).filter((x) => x && String(x.q ?? '').trim());
          if (!items.length) return '';
          const title = String(b.title || 'Câu hỏi thường gặp').trim();
          const id = anchor(title);
          toc.push({ id, text: title, level: 2 });
          items.forEach((x) => { faq.push({ q: String(x.q).trim(), a: stripTags(String(x.a ?? '')).trim() }); count(x.q); count(x.a); });
          return `<section class="b-faq"${E}><h2 id="${id}">${esc(title)}</h2>
            ${items.map((x, k) => `<details${k === 0 ? ' open' : ''}><summary>${esc(x.q)}</summary><div>${nl(x.a)}</div></details>`).join('')}
          </section>`;
        }
        case 'form':
          hasForm = true;
          return `<div class="b-form" data-inline-form data-title="${esc(b.title || '')}" data-text="${esc(b.text || '')}"${E}></div>`;
        case 'divider':
          return `<hr class="b-hr"${E}>`;
        default:
          return '';
      }
    }).join('\n');
    return { html, toc, faq, words, hasForm };
  }

  /* ---------- Thẻ bài viết (trang danh sách, bài liên quan) ---------- */
  function renderCard(p, cats = [], o = {}) {
    const cat = cats.find((c) => c.slug === p.category);
    return `<a class="post-card${o.big ? ' big' : ''}" href="${BASE}/${esc(p.slug)}">
      <div class="pc-img">${img(p.cover, p.title, { widths: [400, 800], w: o.big ? 800 : 600, sizes: o.big ? '(max-width: 820px) 100vw, 640px' : '(max-width: 820px) 100vw, 380px', eager: o.eager }) || '<span class="pc-ph"></span>'}</div>
      <div class="pc-body">
        ${cat ? `<span class="pc-cat">${esc(cat.name)}</span>` : ''}
        <h3>${esc(p.title)}</h3>
        ${p.excerpt ? `<p>${esc(p.excerpt)}</p>` : ''}
        <span class="pc-date">${fmtDate(p.published_at || p.updated_at)}</span>
      </div>
    </a>`;
  }

  const ctaBanner = (blog, pos) => !blog.ctaTitle ? '' : `
  <section class="page-cta blog-cta">
    <div class="container">
      <div class="banner-box">
        <div><h3>${esc(blog.ctaTitle)}</h3>${blog.ctaText ? `<p>${nl(blog.ctaText)}</p>` : ''}</div>
        <a class="btn btn-accent" href="#bao-gia" data-cta="${pos}">${esc(blog.ctaLabel || 'Nhận báo giá')} ${ARROW}</a>
      </div>
    </div>
  </section>`;

  /* ---------- Trang bài viết ---------- */
  function renderArticle(post, ctx = {}) {
    const blog = ctx.blog || {};
    const cats = blog.categories || [];
    const cat = cats.find((c) => c.slug === post.category);
    const r = renderBlocks(post.blocks, { preview: ctx.preview });
    const mins = Math.max(1, Math.round(r.words / 220));
    const ad = !!post.ad_mode;
    const tel = String(ctx.phone || '').replace(/[^\d+]/g, '');
    const tags = String(post.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
    const date = fmtDate(post.updated_at || post.published_at);
    const tocList = (cls) => `<ol class="${cls}">${r.toc.map((t) => `<li class="lv${t.level}"><a href="#${t.id}">${esc(t.text)}</a></li>`).join('')}</ol>`;
    const related = (ctx.related || []).slice(0, 3);
    // Bài quảng cáo chưa có khối form: tự thêm form cuối bài
    const autoForm = ad && !r.hasForm ? `<div class="b-form" data-inline-form data-title="${esc(blog.formTitle || 'Nhận báo giá & tư vấn miễn phí')}" data-text=""></div>` : '';

    return `
  <div class="blog-wrap${ad ? ' is-ad' : ''}">
    <div class="container">
      ${ad ? '' : `<nav class="b-crumbs" aria-label="Đường dẫn"><a href="/">Trang chủ</a><span>›</span><a href="${BASE}">${esc(blog.shortTitle || 'Kiến thức')}</a>${cat ? `<span>›</span><a href="${BASE}/chu-de/${esc(cat.slug)}">${esc(cat.name)}</a>` : ''}</nav>`}
      <header class="post-head">
        ${cat && !ad ? `<a class="pc-cat" href="${BASE}/chu-de/${esc(cat.slug)}">${esc(cat.name)}</a>` : ''}
        <h1${ctx.preview ? ' data-field="title"' : ''}>${esc(post.title || 'Tiêu đề bài viết')}</h1>
        ${post.excerpt ? `<p class="post-lead">${esc(post.excerpt)}</p>` : ''}
        <div class="post-meta">
          ${post.author ? `<span>Tác giả: <b>${esc(post.author)}</b></span>` : ''}
          ${post.reviewer ? `<span class="reviewed">${CHECK}Kiểm duyệt chuyên môn: <b>${esc(post.reviewer)}</b></span>` : ''}
          ${date ? `<span>Cập nhật ${date}</span>` : ''}
          <span>${mins} phút đọc</span>
        </div>
      </header>
      ${safeSrc(post.cover) ? `<figure class="post-cover">${img(post.cover, post.title, { widths: [800, 1200, 1920], w: 1200, sizes: '(max-width: 1240px) 100vw, 1200px', eager: true })}</figure>` : ''}
      <div class="post-grid${r.toc.length ? '' : ' no-toc'}">
        <article class="post-body">
          ${r.toc.length >= 2 ? `<details class="toc toc-inline"${ad ? '' : ' open'}><summary>Nội dung chính</summary>${tocList('toc-list')}</details>` : ''}
          ${r.html}
          ${autoForm}
          ${tags.length && !ad ? `<div class="post-tags">${tags.map((t) => `<span>#${esc(t)}</span>`).join('')}</div>` : ''}
          ${ad ? '' : `<div class="post-share"><span>Chia sẻ:</span>
            <a href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(ctx.url || '')}" target="_blank" rel="noopener">Facebook</a>
            <button type="button" data-copy-link>Sao chép link</button>
          </div>`}
        </article>
        <aside class="post-side">
          ${r.toc.length >= 2 ? `<nav class="toc toc-side" aria-label="Mục lục"><b>Nội dung chính</b>${tocList('toc-list')}</nav>` : ''}
          <div class="side-cta">
            <b>${esc(blog.sideTitle || 'Cần tư vấn chọn than?')}</b>
            <p>${esc(blog.sideText || 'Kỹ sư của chúng tôi hỗ trợ chọn đúng loại than và báo giá trong ngày.')}</p>
            <a class="btn btn-accent" href="#bao-gia" data-cta="sidebar">${esc(blog.ctaLabel || 'Nhận báo giá')} ${ARROW}</a>
            ${tel ? `<a class="side-phone" href="tel:${esc(tel)}">Hotline: <b>${esc(ctx.phone)}</b></a>` : ''}
          </div>
        </aside>
      </div>
    </div>
    ${ad ? '' : ctaBanner(blog, 'bottom')}
    ${related.length && !ad ? `
    <section class="related soft blog-related">
      <div class="container">
        <h2>Bài viết liên quan</h2>
        <div class="blog-grid">${related.map((p) => renderCard(p, cats)).join('')}</div>
      </div>
    </section>` : ''}
  </div>`;
  }

  /* ---------- Trang danh sách bài (/kien-thuc, /kien-thuc/chu-de/…) ---------- */
  function renderHub(o) {
    const blog = o.blog || {};
    const cats = blog.categories || [];
    const active = o.category ? cats.find((c) => c.slug === o.category) : null;
    const posts = o.posts || [];
    const showFeatured = !active && o.page === 1 && posts.length >= 3;
    const [first, ...rest] = posts;
    const pageUrl = (n) => `${active ? `${BASE}/chu-de/${active.slug}` : BASE}${n > 1 ? `?trang=${n}` : ''}`;
    return `
  <div class="blog-wrap">
    <section class="blog-hero">
      <div class="container">
        <nav class="b-crumbs" aria-label="Đường dẫn"><a href="/">Trang chủ</a><span>›</span>${active ? `<a href="${BASE}">${esc(blog.shortTitle || 'Kiến thức')}</a><span>›</span><span>${esc(active.name)}</span>` : `<span>${esc(blog.shortTitle || 'Kiến thức')}</span>`}</nav>
        <h1>${esc(active ? active.name : blog.title || 'Kiến thức')}</h1>
        ${(active ? active.desc : blog.intro) ? `<p>${esc(active ? active.desc : blog.intro)}</p>` : ''}
        ${cats.length ? `<div class="cat-chips">
          <a href="${BASE}"${!active ? ' class="on"' : ''}>Tất cả</a>
          ${cats.map((c) => `<a href="${BASE}/chu-de/${esc(c.slug)}"${active && active.slug === c.slug ? ' class="on"' : ''}>${esc(c.name)}</a>`).join('')}
        </div>` : ''}
      </div>
    </section>
    <section class="blog-list">
      <div class="container">
        ${!posts.length ? `<p class="blog-empty">Chưa có bài viết nào${active ? ' trong chủ đề này' : ''}.</p>` : showFeatured ? `
        <div class="blog-featured">${renderCard(first, cats, { big: true, eager: true })}<div class="blog-featured-side">${rest.slice(0, 2).map((p) => renderCard(p, cats)).join('')}</div></div>
        ${rest.length > 2 ? `<div class="blog-grid">${rest.slice(2).map((p) => renderCard(p, cats)).join('')}</div>` : ''}`
        : `<div class="blog-grid">${posts.map((p, i) => renderCard(p, cats, { eager: i < 3 })).join('')}</div>`}
        ${o.pages > 1 ? `<nav class="blog-pager" aria-label="Phân trang">
          ${o.page > 1 ? `<a href="${pageUrl(o.page - 1)}" rel="prev">‹ Trang trước</a>` : '<span></span>'}
          <span>Trang ${o.page}/${o.pages}</span>
          ${o.page < o.pages ? `<a href="${pageUrl(o.page + 1)}" rel="next">Trang sau ›</a>` : '<span></span>'}
        </nav>` : ''}
      </div>
    </section>
    ${ctaBanner(blog, 'hub')}
  </div>`;
  }

  return { BASE, esc, sanitizeInline, stripTags, safeHref, safeSrc, slugify, fmtDate, renderBlocks, renderArticle, renderHub, renderCard };
});
