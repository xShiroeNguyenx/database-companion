# Database Companion

[English](README.md) · **Tiếng Việt** · [日本語](README.ja.md)

> Ứng dụng desktop gốc (native), nhanh, để quản lý cơ sở dữ liệu quan hệ, dạng tài liệu và khóa‑giá trị — xây dựng bằng **Tauri 2** (Rust) và **React 19**.

![Nền tảng](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-blue)
![Engine](https://img.shields.io/badge/engines-MySQL%20%C2%B7%20PostgreSQL%20%C2%B7%20SQLite%20%C2%B7%20MongoDB%20%C2%B7%20Redis-informational)
![Phiên bản](https://img.shields.io/badge/version-1.6.0-success)
![Stack](https://img.shields.io/badge/Tauri%202%20%C2%B7%20Rust%20%C2%B7%20React%2019-orange)

---

## Tổng quan

**Database Companion** là công cụ quản lý cơ sở dữ liệu tầm cỡ Navicat, dành cho lập trình viên và DBA. Nó mang lại một không gian làm việc thống nhất để duyệt schema, viết và chạy truy vấn, sửa dữ liệu an toàn, thiết kế bảng và di chuyển dữ liệu — trên năm engine và ba mô hình dữ liệu (quan hệ, tài liệu và khóa‑giá trị).

Được xây dựng trên **Tauri 2**, ứng dụng đóng gói dưới dạng chương trình Windows gốc, nhỏ gọn: dùng WebView của hệ thống thay vì nhúng cả một trình duyệt, nên khởi động nhanh và nhẹ RAM hơn các công cụ nền Electron, trong khi lõi Rust xử lý kết nối, streaming và các tác vụ dữ liệu nặng bên ngoài luồng giao diện.

**Engine được hỗ trợ:** MySQL / MariaDB · PostgreSQL · SQLite · MongoDB · Redis.

> **An toàn là trên hết.** Mọi thay đổi dữ liệu — sửa cell inline, DDL, structure sync, thao tác bảng — đều được hiển thị dưới dạng **preview câu lệnh chính xác** trước khi chạy, và các thao tác SQL thực thi trong một transaction. Thông tin đăng nhập không bao giờ nằm trong file cấu hình; chúng được lưu trong kho credential của hệ điều hành (Windows Credential Manager, macOS Keychain, hoặc Secret Service trên Linux).

---

## Tính năng nổi bật

### Kết nối & bảo mật
- **Trình quản lý kết nối** — tạo, sửa, nhân bản, xóa và test profile kết nối, mỗi profile có màu/nhãn tùy chọn.
- **Lưu thông tin đăng nhập an toàn** — mật khẩu được lưu trong **kho credential của hệ điều hành** (qua `keyring`: Windows Credential Manager, macOS Keychain, Linux Secret Service), không bao giờ ghi ra đĩa dưới dạng văn bản thuần. Có tùy chọn *"không lưu mật khẩu / hỏi mỗi lần"* cho từng profile.
- **SSH tunnel** — kết nối qua máy bastion bằng hiện thực SSH thuần Rust (`russh`), xác thực bằng mật khẩu hoặc private key, ghim host‑key theo cơ chế tin‑cậy‑lần‑đầu (SHA‑256).
- **Kết nối chỉ đọc** — từ chối mọi thao tác ghi, ở cả app lẫn server.
- **Nhãn môi trường** — Production, Staging hoặc Development trên cây, tab và thanh trạng thái; trên production, câu lệnh nguy hiểm phải gõ tên database.
- **SSL/TLS** theo từng engine — các chế độ `disabled` / `preferred` / `required` / `verify‑ca` với chứng chỉ CA tùy chọn, và chứng chỉ client cho MySQL/MariaDB và PostgreSQL.
- **Thiết lập kết nối** — thư mục trên cây connection, startup script chạy trên mọi connection mới, query timeout, chu kỳ ping giữ kết nối, ẩn database theo mẫu, và gắn database SQLite bằng `ATTACH`.
- **Quản trị server** — sửa biến server (`SET GLOBAL` / `PERSIST`, `ALTER SYSTEM`), `FLUSH`, tạo user và đổi mật khẩu mà mật khẩu không lọt vào log, thông tin và thống kê kết nối.
- **Giám sát tình trạng** — kết nối được ping tự động (~30 giây); server rớt sẽ được phản ánh ngay trên chỉ báo trạng thái kèm lỗi gốc.

### Duyệt schema
- **Cây đối tượng** — database/schema → bảng, view, procedure, function, trigger, event (gom vào từng folder), tải lười và có ô tìm kiếm.
- **Introspection theo engine** — `information_schema`/`pg_catalog`, SQLite `pragma`, MongoDB `listCollections` (suy field từ mẫu), và Redis `SCAN` (không bao giờ `KEYS *`), với key Redis được nhóm theo dấu `:`.
- **Xoá từ cây** — view, routine, trigger, event, database, schema, hoặc nhiều bảng cùng lúc, luôn hiện SQL trước.
- **Thông tin bảng** — số dòng, kích thước, engine, collation và các metadata khác trong nháy mắt.

### Trình soạn SQL
- **CodeMirror 6** — tô sáng cú pháp theo dialect, autocomplete dựa trên schema và nhiều tab cho mỗi kết nối.
- **Chạy phần bôi đen hoặc cả script** (`Ctrl+Enter`), hoặc chỉ **câu lệnh tại con trỏ** (`Ctrl+Shift+Enter`), với bộ tách câu lệnh tôn trọng từng dialect — kể cả lệnh `DELIMITER` của MySQL cho thân procedure và trigger.
- **SQL log** — panel liệt kê mọi câu lệnh app gửi đi (thời điểm, thời gian chạy, số dòng, lỗi); lọc được, lưu thành script `.sql`, hoặc mở lại một dòng trong tab truy vấn.
- **Nhiều tập kết quả** — mỗi câu lệnh trong script trả về một kết quả; duyệt qua các sub‑tab `Result 1…N · Messages`.
- **Stop** — dừng truy vấn đang chạy ngay trên server.
- **EXPLAIN** — một cú nhấp bọc câu lệnh hiện tại trong lệnh xem plan phù hợp với engine.
- **Query profiling** — nút **Profile** mở cây plan trực quan: mỗi bước có thanh nhiệt thể hiện phần chi phí của riêng nó, thời gian đo thật qua `ANALYZE` trên PostgreSQL và MySQL/MariaDB, và cảnh báo khi ước lượng số dòng lệch hơn 10×. Có thể giữ lại một plan rồi đặt cạnh plan chạy sau để thấy index đã thay đổi điều gì.
- **Tham số truy vấn** — viết `:name` rồi điền giá trị lúc chạy.
- **Commit thủ công** — tab truy vấn giữ thay đổi trong một transaction cho tới khi *Commit* hoặc *Rollback*.
- **Cảnh báo trước UPDATE hoặc DELETE thiếu WHERE.**
- **Chạy tiếp khi gặp lỗi** — tuỳ chọn chạy nốt phần còn lại của script và liệt kê câu lỗi.
- **Tăng năng suất** — find & replace, **Format SQL** (`sql-formatter`), lưu ra `.sql` (`Ctrl+S`), và snippet dùng lại được.

### Lưới kết quả
- **Lưới vẽ bằng canvas** (`glide-data-grid`) mượt mà với hàng trăm nghìn dòng.
- **Phân trang bằng cursor phía backend** — trang đầu trả về ngay; cuộn gần cuối sẽ stream batch tiếp theo. Cursor nằm trong lõi Rust nên tập kết quả lớn không bao giờ làm quá tải giao diện.
- **Sắp xếp & lọc** — nhấp header để sắp xếp, **Shift+click** để thêm khoá sắp xếp; lọc theo từng cột, `COUNT(*)` tổng số dòng, và **lọc nhanh** từ bất kỳ ô nào (`=`, `≠`, `>`, `<`, chứa, bắt đầu/kết thúc bằng, `IS [NOT] NULL`, `IN` từ danh sách dán vào).
- **Nhớ cách xem** — mỗi bảng giữ bộ lọc, thứ tự sắp xếp và cột ẩn của nó.
- **Ẩn cột** từ menu header, và **đi theo khoá ngoại** từ một ô tới dòng được tham chiếu.
- **Sao chép** vùng chọn bất kỳ dưới dạng CSV / TSV / JSON / SQL `INSERT`, với menu ngữ cảnh cho cell/dòng (Set NULL, nhân bản, xóa).
- **Cell inspector** cho văn bản dài, JSON và giá trị nhị phân — gồm chế độ xem hex, nhận diện ảnh, hành động *"tải toàn bộ giá trị"* cho các cell bị cắt bớt, và **lưu ra file**.
- **Biểu đồ inline** — trực quan hóa tập kết quả dưới dạng biểu đồ cột, cột ngang, cột chồng, đường, vùng, phân tán, tròn hoặc vành khuyên, chọn được **nhiều chuỗi dữ liệu**, ngay trong khung kết quả.
- **Dashboard** — sắp nhiều biểu đồ trên cùng một tập kết quả; lưu theo từng tab và khôi phục cùng workspace.

### Sửa dữ liệu an toàn
- **Sửa kết quả truy vấn** — kết quả của câu `SELECT` từ một bảng, có đủ khoá chính, cũng sửa được.
- **Dán từ bảng tính** — một vùng ô được điền vào lưới từ ô đang chọn, tự thêm dòng khi cần.
- **Sửa inline** các cell, cùng chèn/xóa dòng — mọi thay đổi được đệm lại và hiển thị dưới dạng **preview SQL** trước khi chạy trong một transaction.
- **Nhận biết khóa chính** — driver sinh câu lệnh `UPDATE … WHERE pk = ?` có tham số; bảng không có khóa sẽ ở chế độ chỉ‑đọc (SQLite dùng `rowid` thay thế).
- **Editor theo kiểu dữ liệu** — dropdown cho ENUM, checklist cho SET, chọn ngày giờ, và **tra cứu khoá ngoại** có tìm kiếm; **nạp file** vào ô BLOB/text; **nhân bản dòng** có hoặc không kèm khoá.

### MongoDB & Redis
- **MongoDB** — duyệt collection, chạy `find`/`aggregate` với Extended JSON, sửa document (`replaceOne`), chèn/xóa.
- **Redis** — trình duyệt key dựa trên `SCAN` với lọc theo pattern, viewer/editor theo type (string / hash / list / set / zset / stream), trình sửa TTL và console lệnh thô.

### Di chuyển dữ liệu
- **Export** tập kết quả hoặc bảng ra **CSV / JSON / JSON Lines / HTML / Markdown / XML / SQL / Excel (`.xlsx`)** — stream trực tiếp trong Rust, có báo tiến độ và hủy, nên hàng triệu dòng không bao giờ đi qua cầu nối giao diện. SQL có thể viết dạng extended `INSERT`, `INSERT IGNORE`, `REPLACE` / upsert, `UPDATE` hoặc `DELETE` + `INSERT`; các định dạng dạng chữ còn chép thẳng được vào clipboard.
- **Import CSV** — tự nhận dấu phân cách và encoding (UTF‑8/16, Windows‑125x, Shift_JIS, GBK…), tự ánh xạ cột theo tiêu đề có preview, và nạp nhanh bằng `COPY` của PostgreSQL hoặc INSERT nhiều dòng. Có thể làm rỗng bảng trước, và bỏ qua hoặc ghi đè dòng trùng khoá.
- **Chạy file SQL** — thực thi file `.sql` theo từng câu lệnh, có tiến độ và tùy chọn dừng‑khi‑lỗi.
- **Dump & restore** — dump một database (cấu trúc và/hoặc dữ liệu; bảng, view, routine, event, trigger) ra file `.sql`, file nén `.sql.gz` hoặc mỗi object một file, với tuỳ chọn DROP / IF NOT EXISTS, transaction, khoá ngoại và DEFINER; restore chạy script trên một connection.
- **Data transfer** — sao chép bảng giữa các kết nối, bao gồm chuyển **khác engine** với ánh xạ kiểu tự động.
- **Sao lưu theo lịch** — các tác vụ dump định kỳ chạy trong ứng dụng khi ứng dụng đang mở.

### Công cụ schema
- **Table designer** — quản lý cột, index, khóa ngoại, ràng buộc CHECK và tuỳ chọn bảng, giữ nguyên mọi thuộc tính; DDL sinh theo dialect (SQLite phát ra script rebuild đầy đủ khi cần) và luôn được preview trước khi chạy.
- **ERD** — sơ đồ quan hệ thực thể tự động bố cục (React Flow + `elkjs`); nhấp đúp một bảng để mở designer, và export ra PNG.
- **Đối tượng database** — sửa view, procedure, function, trigger và event (bằng form trên MySQL/MariaDB); đổi tên, truncate, drop bảng, hoặc **chép bảng** với phần cấu trúc và dòng tự chọn — tất cả đều preview trước.
- **Routine & mẫu** — chạy procedure hoặc function qua form nhập tham số; tạo view, procedure, function, trigger hay event mới từ mẫu; **tạo database** kèm character set/collation (MySQL) hoặc encoding/template (PostgreSQL).
- **Structure Sync** — so sánh hai schema cùng engine (thiếu / thừa / khác biệt) và áp script sinh ra (có thể sửa) lên đích với xác nhận hai bước.
- **Quản lý người dùng** — sửa quyền theo server, database, bảng và cột, thành viên role và giới hạn tài khoản; chép, tạo hoặc xoá tài khoản, có preview câu lệnh.
- **Công cụ trên cả database** — **tìm text** trong mọi bảng, **sinh dữ liệu test** theo kiểu cột và khoá ngoại, **sửa hàng loạt bảng** (chuyển DB, AUTO_INCREMENT, engine, charset), và **dung lượng object** trên cây cùng trang tổng quan sắp xếp được.
- **Bảo trì** — chạy các thao tác `ANALYZE` / `OPTIMIZE` / `VACUUM` / `REINDEX` phù hợp với engine, trên một hoặc nhiều bảng cùng lúc.
- **Server monitor** — danh sách process trực tiếp có khả năng kill một truy vấn, cùng biến và trạng thái của server.

### Năng suất & không gian làm việc
- **Command palette** (`Ctrl+K`) — nhảy tới bất kỳ bảng, tab hoặc kết nối nào, và kích hoạt các hành động.
- **Yêu thích** — ghim các bảng, view và collection hay dùng.
- **Lịch sử truy vấn** — lưu cục bộ trong SQLite; tìm kiếm được, nhấp đúp để chạy lại.
- **Khôi phục không gian làm việc** — các tab đang mở được nhớ giữa các phiên; tab nào cần kết nối trực tiếp sẽ có nút reconnect inline.
- **AI SQL** *(dùng key của bạn)* — sinh SQL từ ngôn ngữ tự nhiên, giải thích hoặc tối ưu một truy vấn, hoặc **chat nhiều lượt** để tinh chỉnh dần rồi chạy ngay bằng một cú nhấp. Mọi lời gọi đều nhận biết schema (bảng, cột, namespace hiện tại và hình dạng kết quả gần nhất). Dùng **Anthropic Claude** (mặc định `claude-opus-4-8`) hoặc **Google Gemini** (mặc định `gemini-2.5-flash`); provider, model và API key cấu hình trong Settings; key được giữ trong kho bí mật của hệ điều hành.
- **Plugin** — manifest JSON khai báo thêm snippet SQL, lệnh trong menu chuột phải và formatter cột, không chứa mã thực thi. Xem [docs/PLUGINS.md](docs/PLUGINS.md).
- **Chia sẻ nhóm** — export cấu hình kết nối không kèm secret, và chuyển cả workspace (tab, mục yêu thích, snippet, lịch sao lưu, dashboard) giữa các máy.
- **Cập nhật trong ứng dụng** — mỗi ngày kiểm tra một lần và báo phiên bản mới trên thanh trạng thái (tắt được); tải và cài bản phát hành đã ký tại Settings → Updates. Xem [docs/UPDATES.md](docs/UPDATES.md).
- **Giao diện sáng & tối**, batch size / giới hạn dòng / cỡ chữ editor điều chỉnh được, và màu kết nối theo từng profile.
- **Phím tắt** — `Ctrl+Enter` chạy · `Ctrl+Shift+Enter` chạy câu lệnh tại con trỏ · `Ctrl+T` tab truy vấn mới · `Ctrl+W` đóng tab · `Ctrl+K` command palette · `Ctrl+F` tìm trong kết quả · `Ctrl+S` lưu `.sql` · `Delete` trên lưới: set NULL (cell) / đánh dấu xóa (dòng). Phần lớn đổi được trong Settings → Shortcuts.
- **Trạng thái cửa sổ** được nhớ giữa các lần mở.

---

## Cơ sở dữ liệu được hỗ trợ

| Engine | Ghi chú |
|---|---|
| **MySQL / MariaDB** | SQL đầy đủ, sửa dữ liệu, DDL, ERD; các chế độ SSL; giám sát & bảo trì server |
| **PostgreSQL** | Thêm tầng schema trong cây; SQL đầy đủ, sửa dữ liệu, DDL, ERD |
| **SQLite** | Dựa trên file, không cần server; DDL qua rebuild bảng khi ALTER bị hạn chế |
| **MongoDB** | Duyệt collection, `find`/`aggregate`, sửa document (Extended JSON) |
| **Redis** | Trình duyệt key `SCAN`, viewer/editor theo type, TTL, console lệnh thô |

> Phát triển và kiểm thử thủ công chủ yếu trên **Windows 11**. macOS và Linux được build và kiểm tra tự động bởi CI ở mỗi lần push.

---

## Ảnh chụp màn hình

> _TODO: thêm ảnh chụp màn hình (trình quản lý kết nối, SQL editor + lưới, ERD, structure sync) trước khi phát hành._

---

## Cài đặt

Tải bộ cài từ trang Releases, hoặc tự build (xem [Build](#build)):

| Nền tảng | Định dạng |
|---|---|
| **Windows** | NSIS `*.exe`, MSI `*.msi` |
| **macOS** | `*.dmg` (Intel và Apple Silicon) |
| **Linux** | `*.AppImage`, `*.deb` |

Windows 11 đã có sẵn runtime **WebView2** cần thiết để chạy ứng dụng; trên Linux cần `libwebkit2gtk-4.1`.

Sau khi cài, **Settings → Updates** sẽ kiểm tra bản phát hành đã ký mới và cài tại chỗ — xem [docs/UPDATES.md](docs/UPDATES.md) để bật cho bản build của bạn.

---

## Phát triển

**Yêu cầu:** Node.js ≥ 20.19, Rust (stable) và một WebView hệ thống — WebView2 trên Windows (cài sẵn ở Windows 11), WebKit trên macOS, `libwebkit2gtk-4.1-dev` trên Linux.

```bash
npm install --legacy-peer-deps   # glide-data-grid chưa khai báo peer React 19
npm run tauri dev                # chạy dev (Vite + Cargo)
```

**Kiểm tra:**

```bash
npm run check                    # tsc --noEmit
npm test                         # vitest (frontend unit tests)
npm run clippy                   # cargo clippy -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

> Máy ít RAM? Thêm `-j 2` cho Cargo để tránh out‑of‑memory khi build song song.

**Kiểm thử với database thật:**

```bash
docker run -d -p 3306:3306 -e MYSQL_ROOT_PASSWORD=root mysql:8
docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16
docker run -d -p 27017:27017 mongo:7
docker run -d -p 6379:6379 redis:7
```

SQLite không cần server — tạo một kết nối trỏ tới file `.db` bất kỳ (file mới sẽ được tạo nếu chưa tồn tại).

---

## Build

```bash
npm run tauri build
```

Đầu ra nằm trong `src-tauri/target/release/bundle/` — `nsis/*.exe` và `msi/*.msi` trên Windows, `dmg/*.dmg` trên macOS, `appimage/*.AppImage` và `deb/*.deb` trên Linux. Profile release đã bật **LTO + strip** để giảm kích thước binary.

Push một tag `v*` sẽ kích hoạt [`.github/workflows/release.yml`](.github/workflows/release.yml): build đủ mọi nền tảng và đính kèm manifest updater vào một GitHub release ở dạng nháp.

---

## Kiến trúc

Một trait Rust duy nhất, `Connection`, thống nhất ba mô hình dữ liệu (quan hệ / tài liệu / khóa‑giá trị) qua **navigation + execution + capabilities** — mà không ép mọi thứ thành SQL. `DbValue` là một wire format có tag dùng chung cho mọi engine để lưới render đúng từng kiểu mà không stringify mất thông tin. Một session registry giữ các cursor kết quả mở ở backend để phân trang, và secret được lưu tách khỏi profile.

```
src/            React frontend (store Zustand, component theo domain)
src-tauri/src/
  core/         trait Connection, DbValue, QueryInput/Result, SessionRegistry, tunnel
  drivers/      sqlite | mysql | postgres | mongo | redis + engine thực thi SQL chung
  storage/      profiles.json, keyring, history.db, manifest plugin
  commands/     handler #[tauri::command] mỏng, 1 file / domain
```

Xem [PLAN.md](PLAN.md) để biết thiết kế kỹ thuật đầy đủ và lý do lựa chọn.

---

## Roadmap & changelog

- **[ROADMAP.vi.md](ROADMAP.vi.md)** — các cột mốc đã phát hành và những gì đang cân nhắc tiếp theo.
- **[CHANGELOG.vi.md](CHANGELOG.vi.md)** — lịch sử phiên bản (v0.8.0 → v0.9.0 → v1.0.0 → v1.1.0 → v1.2.0 → v1.3.0 → v1.4.0 → v1.5.0 → v1.5.1 → v1.6.0).
- **[docs/PLUGINS.md](docs/PLUGINS.md)** — cách viết một manifest plugin.
- **[docs/UPDATES.md](docs/UPDATES.md)** — bật cập nhật trong ứng dụng cho bản build của bạn.

---

## Bảo mật

- Mật khẩu và secret SSH được lưu trong **kho credential của hệ điều hành**, không bao giờ trong `profiles.json`. File export cấu hình kết nối chỉ chứa cấu hình — không có mật khẩu, passphrase hay host key đã ghim.
- Host key SSH dùng cơ chế **tin‑cậy‑lần‑đầu** với ghim SHA‑256; key bị thay đổi sẽ được cảnh báo, không bao giờ tự chấp nhận âm thầm.
- API key của nhà cung cấp AI được giữ trong **kho bí mật của hệ điều hành**, do backend gắn vào request và chỉ gửi tới nhà cung cấp bạn chọn.
- Mọi thay đổi đều được **preview trước khi thực thi** và các thao tác SQL chạy trong một transaction.
- Plugin là **dữ liệu, không phải mã** — manifest chỉ khai báo được SQL và quy tắc định dạng, không gì khác.
- Bản cập nhật chỉ được cài khi **chữ ký minisign** khớp với public key biên dịch trong bản build.

---

## Giấy phép

Được cấp phép theo một trong hai giấy phép sau (tùy bạn chọn):

- **Apache License, phiên bản 2.0** ([LICENSE-APACHE](LICENSE-APACHE) hoặc <https://www.apache.org/licenses/LICENSE-2.0>)
- **Giấy phép MIT** ([LICENSE-MIT](LICENSE-MIT) hoặc <https://opensource.org/licenses/MIT>)

### Đóng góp

Trừ khi bạn tuyên bố rõ ràng điều ngược lại, mọi đóng góp bạn cố ý gửi để đưa vào dự án này — theo định nghĩa trong giấy phép Apache‑2.0 — sẽ được cấp phép kép như trên, không kèm bất kỳ điều khoản hay điều kiện bổ sung nào.
