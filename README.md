# Landing page + Admin

Landing page than hoạt tính kèm trang admin để sửa chữ, ảnh, có preview trực tiếp.
Nội dung, ảnh và tài khoản admin lưu trên **PostgreSQL**. Deploy trên **Railway**.

## Deploy lên Railway

1. Vào [railway.com](https://railway.com) → **New Project** → **Deploy from GitHub repo** → chọn repo này.
2. Trong project, bấm **+ Create** → **Database** → **PostgreSQL**.
3. Mở service web (repo) → tab **Variables**, thêm:

   | Biến | Giá trị |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (chọn từ gợi ý "Add Reference") |
   | `ADMIN_USERNAME` | tên đăng nhập admin, VD `admin` |
   | `ADMIN_PASSWORD` | mật khẩu mạnh, tối thiểu 8 ký tự |

4. Tab **Settings** → **Networking** → **Generate Domain** để có link public.
5. Mở `https://<domain>/admin`, đăng nhập. Nên **đổi mật khẩu** ngay trong nút 👤.

> `ADMIN_USERNAME`/`ADMIN_PASSWORD` chỉ dùng để tạo tài khoản **đầu tiên** khi DB trống.
> Sau đó quản lý tài khoản trong admin; có thể xoá 2 biến này khỏi Railway.

Mỗi lần `git push` lên nhánh `main`, Railway tự deploy lại. Dữ liệu trong DB giữ nguyên.

## Chạy trên máy

Cần Node.js ≥ 22 và một PostgreSQL (có thể dùng luôn DB trên Railway: Postgres → **Connect** → **Public Network**).

```bash
cp .env.example .env     # rồi điền DATABASE_URL, ADMIN_USERNAME, ADMIN_PASSWORD
npm install
npm run dev
```

Windows: điền `.env` rồi bấm đúp `start.bat`.

## Cấu trúc

| File | Vai trò |
|---|---|
| `server.js` | Server HTTP: route, upload ảnh, API |
| `db.js` | Kết nối PostgreSQL, tạo bảng tự động |
| `xlsx.js` | Tạo file Excel danh sách khách |
| `auth.js` | Mật khẩu (scrypt), phiên đăng nhập, chống dò mật khẩu |
| `index.html` | Trang landing |
| `admin.html` | Trang admin (danh sách ô nhập ở `SCHEMA`) |
| `login.html` | Trang đăng nhập |
| `content.json` | Nội dung mặc định, chỉ nạp vào DB lần đầu |
| `posts.html` | Trình soạn bài viết (`/admin/bai-viet`) |
| `products.html` | Quản lý sản phẩm (`/admin/san-pham`), lưu vào `content.products` qua `PUT /api/products` |
| `blog-render.js` | Vẽ bài viết, dùng chung cho server và xem trước |
| `blog.css` | Giao diện trang bài viết |
| `ai.js` | Trợ lý viết bài: cách dặn bài, khuôn bài, gọi Claude API (nếu có key) |
| `tools/hang-cho.js` | Cho Claude Code đọc phiếu yêu cầu và lưu bài nháp lên web |
| `CLAUDE.md` | Hướng dẫn cho Claude Code (quy trình "viết bài đang chờ") |

**Bảng trong DB:** `users`, `sessions`, `images` (ảnh lưu dạng nhị phân, kèm kích thước), `posts` (bài viết), `ai_requests` (phiếu yêu cầu viết bài), `api_tokens` (mã kết nối Claude Code, lưu dạng băm), `leads` (khách để lại thông tin qua popup báo giá), `content_versions` (mỗi lần Lưu là 1 phiên bản, giữ 30 bản gần nhất).

**Trang chi tiết:** mỗi mục trong admin → *Trang chi tiết* có đường dẫn `/p/<slug>`. Thẻ Năng lực thứ N có link trống hoặc `#` tự trỏ tới trang chi tiết thứ N.

**Popup báo giá:** mọi nút/link có href `#bao-gia` mở popup (gọi, Zalo, form). Thông tin khách xem ở nút 📥 Khách trong admin; nút **⬇ Tải Excel** tải danh sách đang xem (chưa liên hệ hoặc tất cả) thành file `.xlsx` (`xlsx.js`, không cần thư viện ngoài).

## Bài viết (/kien-thuc)

Soạn bài ở **Admin → 📝 Bài viết** (`/admin/bai-viet`). Cài đặt chung (tiêu đề trang, chuyên mục, khối kêu gọi) ở Admin → *Bài viết: cài đặt chung*.

- **Trang:** `/kien-thuc` (danh sách), `/kien-thuc/chu-de/<chuyên-mục>`, `/kien-thuc/<đường-dẫn-bài>`. Nội dung bài được server dựng sẵn thành HTML (Google đọc được), kèm `canonical`, Open Graph, dữ liệu có cấu trúc Article / FAQPage / BreadcrumbList. Có `/sitemap.xml` và `/robots.txt`.
- **Soạn bài dạng khối:** đoạn văn, tiêu đề H2/H3, ảnh, album, danh sách, bảng, ghi chú, trích dẫn, nút kêu gọi, thẻ sản phẩm, hỏi đáp, form báo giá, đường kẻ. Xem trước trực tiếp bên phải.
- **Chèn ảnh:** kéo thả vào đúng chỗ, dán ảnh (Ctrl+V), nút **+** giữa các khối, hoặc *Thư viện ảnh*. Ảnh lưu kèm kích thước, tự thu nhỏ WebP nhiều cỡ.
- **Dán từ Word / Google Docs:** tự tách tiêu đề, đoạn, danh sách, bảng, ảnh. Ảnh có link (Google Docs) được server tải về (chỉ https, chặn địa chỉ nội bộ); ảnh từ Word trên máy không tự tải được → ô ảnh hiện ⚠ để kéo thả lại. Dán bảng từ Excel vào ô bảng để điền nhanh.
- **Tin tức trên trang chủ:** khối `#tin-tuc` hiện các bài mới nhất đã đăng (bỏ bài chế độ quảng cáo), nút xem tất cả → `/kien-thuc`. Menu tự có mục "Tin tức" → `/kien-thuc` nếu menu chưa có link tới trang bài viết. Chỉnh ở Admin → *Tin tức (trang chủ)* (tiêu đề, mô tả, số bài, tên trên menu; bỏ trống tên = không thêm vào menu). `/tin-tuc` chuyển hướng 301 về `/kien-thuc`. Menu dài hơn chỗ trống thì tự chuyển sang nút ☰.
- **Trạng thái:** Nháp / Đã đăng / Hẹn giờ (ngày đăng ở tương lai). Bài nháp xem trước bằng `?xem-truoc` khi đã đăng nhập (không cho Google).
- **Chế độ quảng cáo** (mỗi bài): menu rút gọn, hiện SĐT ở header, tự thêm form báo giá cuối bài, ẩn khỏi trang Kiến thức + sitemap, `noindex`.
- **Đo lường:** `view_article`, `scroll_50`, `scroll_90`, `article_cta_click` (`cta_position`), kèm `article_slug`, `article_category`, `article_ad_mode`. `generate_lead` có thêm `lead_form` (`popup`/`inline`) và `article_slug`.
- **✨ Gợi ý viết bài (Claude):** nút ở danh sách bài. Trả lời 10 câu hỏi (chủ đề, mục đích SEO/quảng cáo/chăm sóc khách, người đọc, từ khoá, chuyên mục, sản phẩm, độ dài, giọng văn, khối cần có, thông tin thật) → Claude viết bài nháp đầy đủ khối, SEO title/mô tả, gợi ý chỗ đặt ảnh, kèm ô *Cần kiểm tra trước khi đăng*. Có nút để Claude gợi ý 6 chủ đề không trùng bài đã có. Có 2 cách để Claude viết:
  - **Claude Code (gói Pro/Max, không tốn thêm):** bấm **📨 Gửi cho Claude Code** → lưu phiếu chờ. Mở Claude Code ở thư mục dự án, gõ `viết bài đang chờ` → Claude Code chạy `node tools/hang-cho.js list`, viết, rồi `save` thành bài nháp. Lần đầu tạo **🔑 Mã kết nối** trong hộp và ghi vào `.env`: `CARBONTECH_TOKEN=ct_...` (tuỳ chọn `CARBONTECH_URL`). Mã chỉ được đọc bài/phiếu/ảnh, lưu bài nháp từ phiếu, sửa bài, đổi trạng thái phiếu, tải ảnh từ link; không xoá bài, không đổi nội dung trang chủ, tài khoản hay xem khách hàng.
  - **Claude API (tuỳ chọn):** đặt biến `ANTHROPIC_API_KEY` trên Railway → hiện thêm nút **✍ Viết ngay** và **💡 Gợi ý chủ đề** chạy thẳng trên web (trả tiền theo lượt dùng).
   Mô hình `claude-opus-5-5`, chạy nền và trang tự hỏi kết quả mỗi 2,5 giây (tránh Cloudflare cắt kết nối sau 100 giây), mỗi tài khoản 1 việc một lúc. Bật `fallbacks: "default"`: nếu Claude từ chối vì bộ lọc an toàn thì tự chạy lại bằng mô hình dự phòng.
- `sample-posts.json`: 3 bài mẫu, chỉ nạp (trạng thái Nháp) khi bảng `posts` còn trống.

## Báo Telegram khi có khách mới

Mỗi lần khách gửi form báo giá, bot gửi tin nhắn gồm tên, SĐT (bấm để copy), công ty, ứng dụng, sản lượng, nhu cầu, nguồn (Google Ads/từ khóa/chiến dịch), trang gửi form.

1. Trong Telegram, nhắn [@BotFather](https://t.me/BotFather) → `/newbot` → đặt tên → nhận **token** dạng `123456:ABC-...`.
2. Lấy **chat ID**:
   - Nhận riêng: nhắn bot vừa tạo 1 tin bất kỳ (bấm *Start*).
   - Nhận trong nhóm: thêm bot vào nhóm rồi gửi 1 tin trong nhóm.

   Sau đó mở `https://api.telegram.org/bot<TOKEN>/getUpdates`, tìm `"chat":{"id": ...}`. ID nhóm là số âm, VD `-1001234567890`.
3. Railway → service web → **Variables**, thêm `TELEGRAM_BOT_TOKEN` và `TELEGRAM_CHAT_ID`. Gửi cho nhiều nơi: các ID cách nhau dấu phẩy, VD `123456789,-1001234567890`.

Khi khởi động, log in ra dòng `Telegram: bật` hoặc `Telegram: tắt`. Nếu Telegram lỗi (sai token, bot chưa được Start…) form vẫn lưu khách bình thường; lỗi in ra log `⚠️ Không gửi được Telegram`.

## Đo lường cho Google Ads

- **Google Tag Manager:** nhập mã `GTM-XXXXXXX` trong admin → *SEO / Google*. Để trống = tắt. Không chạy trong khung xem trước của admin.
- **Sự kiện đẩy vào `dataLayer`** (trong GTM tạo trigger *Custom Event* đúng tên):

  | Sự kiện | Khi nào | Tham số |
  |---|---|---|
  | `generate_lead` | Gửi form báo giá thành công | `lead_application`, `lead_volume` |
  | `click_call` | Bấm số điện thoại (popup, thanh dưới, footer) | `contact_location` |
  | `click_zalo` | Bấm Zalo | `contact_location` |
  | `click_email` | Bấm email | `contact_location` |
  | `open_quote` | Mở popup báo giá | — |

- **Nguồn khách:** `gclid`, `gbraid`, `wbraid`, `utm_*` của lượt vào đầu tiên được lưu (sessionStorage) và gửi kèm form, kể cả khi khách đã chuyển sang trang chi tiết. Xem ở nút 📥 Khách (dòng 🔎). Nên bật *Auto-tagging* trong Google Ads và thêm `utm_term={keyword}` vào *Final URL suffix* để thấy từ khóa.
- **Form báo giá** có thêm ô *Ứng dụng* và *Sản lượng dự kiến*; danh sách lựa chọn sửa trong admin → *Popup báo giá* (mỗi dòng 1 lựa chọn, để trống = ẩn ô).
- **Thanh Gọi / Zalo / Báo giá** cố định ở đáy màn hình điện thoại; tắt trong admin → *Popup báo giá*.

Khôi phục bản cũ (chạy trong tab **Data → Query** của Postgres trên Railway):
```sql
SELECT id, created_at FROM content_versions ORDER BY id DESC;      -- xem các bản
INSERT INTO content_versions (data) SELECT data FROM content_versions WHERE id = <ID>;  -- khôi phục
```
Sau đó redeploy (hoặc chờ server khởi động lại) để xoá cache.

## Bảo mật
- Mật khẩu băm bằng scrypt + salt; phiên đăng nhập lưu dạng hash, cookie `HttpOnly`, `Secure`, `SameSite=Lax`, hết hạn sau 7 ngày.
- Khoá đăng nhập 15 phút sau 10 lần sai liên tiếp (theo IP).
- Chống CSRF: request ghi phải có header riêng + Origin trùng tên miền.
- Ảnh được kiểm tra theo nội dung file (không tin đuôi file); SVG phục vụ kèm CSP sandbox.
- Không có trang đăng ký công khai; tài khoản chỉ do admin tạo.
