# Lộ trình (Roadmap)

[English](ROADMAP.md) · **Tiếng Việt** · [日本語](ROADMAP.ja.md)

Lộ trình này đưa ra góc nhìn ở cấp độ sản phẩm về Database Companion: những gì đã phát hành và những gì đang được cân nhắc tiếp theo. Về thiết kế kỹ thuật và kiến trúc đầy đủ, xem [PLAN.md](PLAN.md); về lịch sử phiên bản chi tiết, xem [CHANGELOG.vi.md](CHANGELOG.vi.md).

---

## Đã phát hành

### ✅ v0.8.0 — Lõi (beta)
Nền móng: một client đa engine hoạt động được.

- Năm engine: MySQL/MariaDB, PostgreSQL, SQLite, MongoDB, Redis.
- Trình quản lý kết nối với lưu thông tin đăng nhập an toàn (Windows Credential Manager) và test kết nối.
- Cây schema, SQL editor nhận biết dialect (autocomplete, nhiều tab), và lưới kết quả canvas với phân trang cursor phía backend.
- Sửa dòng inline an toàn với preview SQL trong một transaction.
- Duyệt MongoDB (`find`/`aggregate`/sửa document) và trình duyệt key Redis `SCAN` với editor theo type, TTL và console thô.
- Export (CSV/JSON/SQL) và import CSV; table designer; ERD; lịch sử truy vấn; filter bar; health ping; lưu trạng thái cửa sổ; bộ cài NSIS/MSI.

### ✅ v0.9.0 — Tính năng nâng cao (beta)
Đưa công cụ lên ngang tầm các client lâu đời.

- Nâng cấp lưới & editor: sắp xếp theo header, lọc từng cột, `COUNT(*)`, sao chép dạng CSV/TSV/JSON/SQL, cell inspector phong phú (hex/ảnh/giá trị đầy đủ), tìm trong kết quả, find & replace, Format SQL, lưu `.sql`, snippet.
- SSH tunnel và SSL/TLS theo từng engine.
- Đối tượng database đầy đủ: view, procedure, function, trigger, event — với xem/sửa định nghĩa và thao tác bảng (rename/truncate/drop/duplicate).
- Nhiều tập kết quả, EXPLAIN, và giám sát server (process list/kill, variables/status, bảo trì).
- Dump/restore, data transfer cùng engine, và export Excel (`.xlsx`).

### ✅ v1.0.0 — Bản phát hành ổn định đầu tiên
Hoàn thiện, an toàn và bộ tính năng nâng cao.

- Hộp thoại Settings, khôi phục không gian làm việc với reconnect inline, và giao diện sáng/tối.
- Command palette (`Ctrl+K`) và mục yêu thích.
- Structure Sync (so sánh schema + áp dụng) và quản lý người dùng (user/role + grant).
- Data transfer khác engine với ánh xạ kiểu, và data compare.
- Biểu đồ kết quả inline (cột/đường/tròn).
- Sao lưu theo lịch.
- AI SQL — sinh, giải thích và tối ưu truy vấn với Anthropic Claude hoặc Google Gemini (dùng key của bạn).
- Độ tin cậy: xử lý đúng các giá trị lớn (>4 KB) khi export/dump/transfer; quy trình tích hợp liên tục (CI).

### ✅ v1.1.0 — Profiling, plugin & làm việc nhóm
Toàn bộ roadmap sau 1.0 đã được hiện thực.

- **Query profiling** — trình xem query‑plan trực quan: thanh nhiệt theo chi phí riêng của từng bước, thời gian đo thật qua `ANALYZE`, và cảnh báo khi ước lượng số dòng lệch hơn 10×.
- **Nhiều trực quan hóa hơn** — 8 loại biểu đồ, chọn nhiều chuỗi dữ liệu, cùng chế độ Dashboard đặt nhiều biểu đồ trên cùng một tập kết quả.
- **AI phong phú hơn** — prompt nhận biết schema và khung chat nhiều lượt để tinh chỉnh truy vấn, chạy ngay bằng một cú nhấp.
- **Khả năng mở rộng** — API plugin khai báo bằng JSON (snippet, lệnh trong menu chuột phải, formatter cột), không chứa mã thực thi.
- **Tính năng nhóm** — gói cấu hình kết nối chia sẻ được (không kèm secret) và export/import toàn bộ workspace.
- **Tự động cập nhật** — cập nhật trong ứng dụng qua `tauri-plugin-updater` (cần khóa ký và endpoint phát hành; xem `docs/UPDATES.md`).
- **Build đa nền tảng** — CI và workflow release cho Windows, macOS (Intel + Apple Silicon) và Linux, mỗi nền tảng dùng kho credential gốc của hệ điều hành.

### ✅ v1.2.0 — Bắt kịp HeidiSQL
Bắt kịp những tính năng HeidiSQL có, ở những gì dùng hằng ngày.

- **Lưới & sửa dữ liệu** — lọc nhanh từ một ô, đi theo và tra cứu khoá ngoại, editor ENUM/SET và ngày giờ, nạp/lưu BLOB từ file, sắp xếp nhiều cột, ẩn cột, nhân bản dòng không kèm khoá.
- **Thực thi SQL** — log mọi câu lệnh app gửi đi, hỗ trợ `DELIMITER` của MySQL, chạy câu lệnh tại con trỏ, chạy routine có tham số, mẫu tạo object.
- **Công cụ trên cả database** — tìm text trong mọi bảng, sinh dữ liệu test, sửa hàng loạt bảng, dung lượng object.
- **Export & dump** — HTML / Markdown / XML / JSON Lines và thêm biến thể SQL; nhiều tuỳ chọn dump hơn; import CSV thông minh hơn.
- **Kết nối & quản trị** — thư mục connection, startup script, query timeout, ping giữ kết nối, ẩn database, chứng chỉ client SSL, sửa biến server, FLUSH, mật khẩu user, SQLite ATTACH.
- **Cập nhật trong app** — đã bật, bản phát hành được ký và đăng trên GitHub.

### ✅ v1.3.0 — Designer đầy đủ, quyền user & form cho object
Đợt bắt kịp HeidiSQL thứ hai.

- **Trình thiết kế bảng** — mọi thuộc tính của cột, index, khoá ngoại, CHECK và bảng, không mất gì khi đổi bảng.
- **Quyền user** — theo server, database, bảng và cột, cùng role, giới hạn và chép tài khoản.
- **Dừng truy vấn đang chạy** ngay trên server.
- **Object database** — form cho view, routine, trigger và event; chép bảng với phần cấu trúc và dòng tự chọn; bảo trì nhiều bảng cùng lúc.
- **Dữ liệu** — import CSV bỏ qua hoặc ghi đè dòng đã có, mỗi file một dòng vào cột BLOB, sinh sẵn câu SQL và giá trị ô.
- **Không gian làm việc** — đổi tên và đóng hàng loạt tab, gập code, phím tắt tuỳ biến, SQL log ghi ra đĩa.

### ✅ v1.4.0 — Sửa kết quả truy vấn, tham số & múi giờ an toàn hơn
Đợt bắt kịp HeidiSQL thứ ba.

- **Kết quả truy vấn** sửa được khi lấy từ một bảng và có đủ khoá chính.
- **Tab truy vấn** — tham số `:name`, và tuỳ chọn chạy tiếp khi gặp lỗi.
- **Lưới** — dán từ bảng tính; mỗi bảng nhớ bộ lọc, thứ tự sắp xếp và cột ẩn.
- **Cây schema** — xoá view, routine, trigger, event, database, schema và nhiều bảng cùng lúc.
- **Múi giờ MySQL** — connection theo server; dump và transfer giữ đúng thời điểm giữa các server.

### ✅ v1.5.0 — Thông báo cập nhật

- **Thông báo cập nhật** — mỗi ngày kiểm tra một lần, báo phiên bản mới trên thanh trạng thái và không bao giờ tự cài.

### ✅ v1.6.0 — Làm việc với production an toàn hơn *(hiện tại)*

- **Kết nối chỉ đọc** — cả app lẫn server đều từ chối ghi.
- **Nhãn môi trường** — Production, Staging, Development; câu lệnh nguy hiểm trên production phải gõ tên database.
- **Cảnh báo** UPDATE và DELETE thiếu WHERE.
- **Commit thủ công** — tab truy vấn giữ thay đổi trong transaction cho tới khi Commit hoặc Rollback.
- **So sánh query plan** — đặt hai plan cạnh nhau để thấy một index thực sự thay đổi điều gì.
- **Key AI** nằm trong kho bí mật của hệ điều hành.

---

## Dự kiến / đang cân nhắc

Đây là những hướng đang được khám phá, không phải cam kết. Ưu tiên có thể thay đổi theo phản hồi.

- **Thêm engine** — Oracle.
- **Plugin mạnh hơn** — đóng góp cả panel và định dạng export, không chỉ SQL và formatter.
- **Đồng bộ workspace qua server** — hiện tại chia sẻ bằng file; bản có máy chủ sẽ giúp cả nhóm tự động đồng bộ.

Có yêu cầu? Vui lòng mở một issue.
