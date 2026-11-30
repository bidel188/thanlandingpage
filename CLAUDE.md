# Ghi chú cho Claude Code

Website landing + blog than hoạt tính (carbontech.vn). Node.js không framework, PostgreSQL, deploy Railway. Xem README.md.
Người dùng nói tiếng Việt, không phải lập trình viên: trả lời tiếng Việt, ngắn gọn, dễ hiểu.

## Viết bài theo phiếu yêu cầu ("viết bài đang chờ")

Ở Admin → Bài viết → ✨ Gợi ý viết bài, người dùng trả lời câu hỏi và bấm **Gửi cho Claude Code**, tạo một phiếu chờ trên web.
Khi người dùng nói "viết bài đang chờ" (hoặc tương tự):

1. Chạy `node tools/hang-cho.js list`. Lệnh in ra cách viết (áp dụng cho mọi bài), khuôn JSON và từng phiếu kèm yêu cầu.
   - Nếu báo thiếu `CARBONTECH_TOKEN`: nhờ người dùng tạo mã ở hộp ✨ Gợi ý viết bài → 🔑 Mã kết nối Claude Code, dán vào chat, rồi ghi vào `.env` dòng `CARBONTECH_TOKEN=...` (`.env` đã nằm trong .gitignore, không commit).
2. Với mỗi phiếu, tự viết bài theo đúng "cách viết" và yêu cầu của phiếu. Bài là một object JSON đúng khuôn: `title, excerpt, category, tags, seo_title, seo_desc, checks[], blocks[]`.
   - Mỗi block là một trong: `{type:"h2"|"h3", text}`, `{type:"p", html}`, `{type:"list", style:"ul"|"ol"|"check", items[]}`, `{type:"table", caption, rows[][]}` (hàng đầu là tiêu đề cột), `{type:"note", tone:"tip"|"info"|"warn", title, html}`, `{type:"img", alt, caption}` (chỗ gợi ý đặt ảnh), `{type:"cta", title, text, label}`, `{type:"faq", title, items[{q,a}]}`, `{type:"form", title, text}`.
   - Không bịa thông tin riêng của công ty (giá, khách hàng, chứng nhận, dự án). Con số cần xác nhận thì ghi vào `checks`.
3. Lưu JSON vào thư mục scratchpad (không lưu trong dự án), chạy `node tools/hang-cho.js save <id> <file.json>`. Server tự làm sạch HTML, tạo bài **nháp** và đánh dấu phiếu xong.
4. Báo lại cho người dùng: tên bài, link sửa và link xem trước, các mục cần kiểm tra. Nhắc họ thêm ảnh, xoá ô "Cần kiểm tra" rồi mới đăng.

Không tự đăng bài (`status: published`) trừ khi người dùng bảo rõ. `node tools/hang-cho.js cancel <id>` để huỷ phiếu, `done` để xem phiếu đã xong.
