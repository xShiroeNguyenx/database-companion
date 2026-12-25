# Nhật ký thay đổi (Changelog)

[English](CHANGELOG.md) · **Tiếng Việt** · [日本語](CHANGELOG.ja.md)

Mọi thay đổi đáng chú ý của Database Companion được ghi lại ở đây. Định dạng dựa trên [Keep a Changelog](https://keepachangelog.com/), và dự án tuân theo [Semantic Versioning](https://semver.org/).

---

## [1.6.0] — 2026-12-25

Làm việc với production an toàn hơn: kết nối chỉ đọc, nhãn môi trường, hỏi lại trước câu lệnh nguy hiểm và commit thủ công.

### Thêm mới
- **Kết nối chỉ đọc** — tuỳ chọn trong phần cài đặt kết nối, từ chối mọi thao tác ghi: trình soạn SQL, lưới, designer, import, restore, sync, MongoDB và Redis. MySQL/MariaDB, PostgreSQL và SQLite còn được yêu cầu tự từ chối ghi. Không gọi được procedure, vì procedure có thể sửa dữ liệu. Tính năng này chặn thao tác nhầm; muốn khoá thật thì dùng tài khoản không có quyền ghi.
- **Nhãn môi trường** — đánh dấu kết nối là Production, Staging hoặc Development. Nhãn hiện trên cây, trên tab và ở thanh trạng thái.
- **Gõ tên để xác nhận trên production** — DROP, TRUNCATE, `ALTER … DROP`, UPDATE/DELETE thiếu WHERE, chạy file SQL và các lệnh Redis như `FLUSHALL` đều yêu cầu gõ tên database trước khi chạy.
- **Cảnh báo UPDATE và DELETE thiếu WHERE** trên mọi kết nối.
- **Commit thủ công** — tuỳ chọn riêng của từng tab truy vấn (*Options → Manual commit*). Các lần chạy nằm chung một transaction cho tới khi bấm *Commit* hoặc *Rollback*; đóng tab, ngắt kết nối hay thoát app đều hỏi trước. MySQL tự commit quanh các câu như CREATE và DROP, và tab sẽ báo khi việc đó xảy ra.
- **So sánh query plan** — trong trình xem plan, nút *Keep to compare* giữ lại một plan. Thêm index hoặc sửa truy vấn rồi chạy lại, hai plan sẽ đặt cạnh nhau: bước nào đổi, giờ dùng index nào, chi phí và thời gian thay đổi ra sao.

### Thay đổi
- **Key AI được chuyển vào kho bí mật** của hệ điều hành, cùng chỗ với mật khẩu. Trước đây key nằm trong cài đặt cục bộ của app mà không mã hoá. Key đang có tự chuyển ở lần mở đầu tiên; app không hiện lại key đã lưu, chỉ cho thay hoặc xoá.
- Lưu kết nối với cài đặt chỉ đọc khác trước sẽ ngắt kết nối đó, để kết nối đang mở không chạy tiếp ở chế độ cũ.

### Sửa lỗi
- **`BEGIN` thiếu `COMMIT` trong tab truy vấn bị giữ mở trên connection dùng chung**, có thể chặn hoặc nuốt mất các thay đổi sau đó ở bất kỳ đâu trong app. Giờ nó được rollback khi chạy xong, kèm thông báo.
- **Câu hỏi xác nhận trước khi xoá, bỏ thay đổi hay đóng tab chưa bao giờ hiện ra**, và thao tác được thực hiện ngay, ví dụ khi xoá kết nối hoặc xoá lịch sử. Giờ ứng dụng hỏi bằng hộp thoại của chính nó và chờ câu trả lời.
- **Lỗi có thể bị che sau một câu INSERT, UPDATE hay DELETE thành công**: khi lần chạy tiếp theo trong tab bị lỗi, *Messages* vẫn hiện kết quả thành công của lần trước. Giờ lỗi được hiện lên đầu.
- **Trình xem plan bỏ sót bước**: trên MariaDB chỉ hiện bảng cuối của phép join và không có subquery, trên MySQL 8 khi dùng ANALYZE thì mất mọi bước lọc và phần lớn bước tra index. Chi phí của MySQL cũng không hiện.
- **ANALYZE trong trình xem plan bị lỗi trên MariaDB**, vì MariaDB dùng lệnh riêng.
- Khi dùng ANALYZE, các thanh trong trình xem plan giờ thể hiện thời gian đo được như mô tả, không phải chi phí ước tính.
- Giao diện sáng: chữ màu vàng, xanh lá và xanh dương quá nhạt, khó đọc.

---

## [1.5.1] — 2026-12-24

Truy vấn chạy lại được trên các server tương thích MySQL mà bản v1.3.0 đến v1.5.0 không đọc được.

### Sửa lỗi
- **Mọi truy vấn và bảng đều báo lỗi trên một số server tương thích MySQL**: *mismatched types; Rust type `u64` … is not compatible with SQL type `BIGINT`*. Các server này gửi connection id (nút *Stop* cần tới) dạng số có dấu, trong khi app chỉ nhận số không dấu.
- **MySQL 8: không tải được cây schema và cấu trúc bảng** khi server gửi tên object và kiểu cột dạng nhị phân.
- Số dòng ước lượng, kích thước và giá trị AUTO_INCREMENT kế tiếp trong thông tin bảng bị bỏ trống khi server gửi dạng số không dấu.

---

## [1.5.0] — 2026-12-24

App giờ tự báo khi có phiên bản mới.

### Thêm mới
- **Thông báo cập nhật** — mỗi ngày một lần app kiểm tra phiên bản mới và hiện trên thanh trạng thái; bấm vào để đọc ghi chú phát hành và cài. App không bao giờ tự cài. Việc kiểm tra gọi tới GitHub để hỏi bản phát hành mới nhất, và tắt được trong Settings → Updates.

---

## [1.4.0] — 2026-12-24

Sửa dữ liệu ngay trong kết quả truy vấn, xoá object từ cây, dán từ bảng tính và dùng tham số trong truy vấn. Connection MySQL và MariaDB giờ dùng múi giờ của server.

### Thêm mới
- **Sửa kết quả truy vấn** — kết quả của câu `SELECT` đơn giản từ một bảng sửa được như chính bảng đó, có cùng bước xem trước SQL, khi kết quả có đủ khoá chính. Kết quả khác vẫn chỉ đọc và có nêu lý do.
- **Xoá object từ cây** — view, procedure, function, trigger, event, database và schema, cùng nhiều bảng một lúc (xoá hoặc làm rỗng). SQL luôn hiện trước; xoá database hoặc schema còn phải gõ lại tên.
- **Dán một vùng ô** từ Excel hoặc bảng tính khác vào lưới. Phần vượt quá dòng cuối thành dòng mới, và chưa lưu gì cho tới khi bạn áp dụng thay đổi.
- **Tham số truy vấn** — viết `:name` trong truy vấn rồi điền giá trị lúc chạy, có xem trước phần sẽ đưa vào SQL.
- **Nhớ cách xem từng bảng** — bộ lọc, thứ tự sắp xếp và cột ẩn được giữ khi mở lại bảng, có thông báo khi đang áp dụng bộ lọc đã lưu.
- **Chạy tiếp khi gặp lỗi** — tuỳ chọn trong tab truy vấn: chạy nốt các câu còn lại của script và liệt kê câu lỗi trong *Messages*.

### Thay đổi
- **Dump, data transfer, so sánh dữ liệu và structure sync chạy ở UTC**, nên `TIMESTAMP` vẫn là cùng một thời điểm khi đi giữa các server khác múi giờ. File dump tự đặt múi giờ, giống mysqldump. File dump tạo bởi bản cũ được nhận ra và restore theo UTC.
- File export từ lưới hoặc từ truy vấn (CSV, Excel, SQL…) chứa giá trị `TIMESTAMP` theo múi giờ của server, đúng như đang hiển thị. Muốn chuyển dữ liệu sang server khác múi giờ, hãy dùng dump hoặc data transfer.

### Sửa lỗi
- **`NOW()` và cột `TIMESTAMP` theo múi giờ của server** trên MySQL/MariaDB. Trước đây app đặt mọi connection về UTC, nên `NOW()` ghi vào cột `DATETIME` bị lệch đúng bằng độ lệch múi giờ của server. `SET time_zone` trong startup script vẫn được ưu tiên, nhưng không còn cần chỉ để né lỗi này.
- **Giá trị `TIMESTAMP` được ghi không kèm offset.** MariaDB ở strict mode từ chối dạng cũ (`2026-01-01T00:00:00+00:00`), nên sửa ô, restore hoặc transfer cột này có thể báo lỗi.
- File dump của database MySQL/MariaDB có event chứa SQL mode thay vì câu lệnh tạo event, và không mở được định nghĩa của event. Event giờ cũng giữ đúng múi giờ của nó.

---

## [1.3.0] — 2026-12-24

Trình thiết kế bảng và quản lý quyền user đầy đủ, form sửa view và routine, và nút dừng truy vấn đang chạy. Bản này cũng sửa lỗi đổi bảng làm mất thuộc tính cột mà không báo.

### Thêm mới
- **Dừng truy vấn đang chạy** — *■ Stop* trong tab truy vấn, tab bảng và tab tìm kiếm dừng truy vấn trên server, không chỉ ở cửa sổ. Phép đếm dòng quá năm giây giờ cũng được dừng trên server.
- **Trình thiết kế bảng đầy đủ** — comment, character set và collation, `ON UPDATE`, cột generated, thứ tự cột, thứ tự khoá chính, loại index và độ dài prefix, khoá ngoại sang database/schema khác, ràng buộc CHECK, và tuỳ chọn bảng (engine, charset, comment, AUTO_INCREMENT, row format). Phần nào của bảng mà designer không biểu diễn được thì được liệt kê ra.
- **Quyền user** — *User management* sửa quyền theo server, database/schema, bảng và cột, thành viên role, giới hạn và thuộc tính tài khoản, chép hoặc xoá tài khoản. Câu GRANT/REVOKE hiện ra trước khi chạy.
- **Sửa view, routine, trigger và event** — object MySQL/MariaDB mở bằng form (definer, tham số, security, lịch chạy…), dùng được cả khi tạo mới. Object giữ nguyên SQL mode và múi giờ lúc được tạo; khi MySQL buộc phải drop để sửa, bản cũ được khôi phục nếu tạo bản mới thất bại. Định nghĩa trên PostgreSQL và SQLite sửa dạng chữ và áp trong một transaction.
- **Copy table…** thay cho *Duplicate…*: chọn index, khoá ngoại, ràng buộc CHECK, dữ liệu (kèm điều kiện WHERE) và database/schema đích. Câu lệnh hiện ra trước, và việc chép dòng dừng được.
- **Import CSV** — làm rỗng bảng trước, và chọn cách xử lý dòng trùng khoá: dừng, giữ dòng cũ, hoặc ghi đè.
- **Maintain tables…** — chạy ANALYZE, OPTIMIZE, CHECK, REPAIR, VACUUM hoặc REINDEX trên nhiều bảng, có kết quả từng bảng.
- **Insert files…** — mỗi file thành một dòng mới trong cột nhị phân, tên file ghi vào cột khác nếu muốn.
- **Generate SQL** — chuột phải vào bảng để lấy SELECT, INSERT, UPDATE hoặc DELETE điền sẵn cột.
- **Insert value** — chuột phải vào ô để ghi ngày giờ hiện tại, ngày, giờ, UUID hoặc Unix timestamp.
- **Tab** — đổi tên (nhấp đúp), đóng các tab khác, bên trái, bên phải hoặc tất cả.
- **Trình soạn SQL** — gập code và tuỳ chọn xuống dòng tự động.
- **Phím tắt** đổi hoặc tắt được trong Settings → *Shortcuts*; Ctrl+PageUp / Ctrl+PageDown chuyển tab.
- **Ghi SQL log ra file** — mặc định tắt; mỗi ngày một file, giữ trong số ngày bạn chọn. Mật khẩu trong câu lệnh tài khoản được che, các giá trị khác thì không.

### Đã sửa
- **Đổi bảng không còn làm mất thuộc tính.** Trên MySQL/MariaDB, sửa một cột trong designer làm mất comment, character set, collation, `ON UPDATE` và biểu thức generated; SQLite rebuild làm mất ràng buộc CHECK, trigger và nhiều thứ khác; *Structure Sync* không nhận ra những khác biệt này.
- Kết nối MySQL/MariaDB không còn thay đổi SQL mode của server: `||` mang đúng nghĩa server quy định, và routine tạo từ app không còn giữ một mode khác.
- Mở routine MySQL mà tài khoản không được đọc nội dung từng hiện SQL mode thay cho định nghĩa; giờ app báo rõ.
- Data transfer và dump giữ nguyên giá trị identity, cột nhị phân và cột generated.

### Thay đổi
- Menu chuột phải của cây schema gom nhóm *New object*, *Generate SQL* và *Maintain*.
- Câu lệnh dài hơn 100.000 ký tự bị cắt bớt trong SQL log.

---

## [1.2.0] — 2026-12-24

Các tính năng lưới dữ liệu, sửa dữ liệu, làm việc với câu truy vấn, kết nối và quản trị server mà người dùng HeidiSQL dùng hằng ngày (roadmap M6, phần 1–5).

### Đã thêm
- **Lọc nhanh** — chuột phải một ô trong tab bảng → *Quick filter* để thêm `= giá trị`, `≠`, `>`, `<`, *contains*, *starts with*, *ends with*, `IS NULL` hoặc `IS NOT NULL` vào ô WHERE; *Filter by typed value / list…* còn tạo được `IN (…)` từ một danh sách dán vào. Ký tự đại diện của LIKE trong giá trị được escape, nên `50%` được so khớp đúng nguyên văn. Nút ✕ cạnh ô WHERE để xoá bộ lọc.
- **Đi theo khoá ngoại** — *Go to referenced row* mở bảng được tham chiếu, lọc sẵn đúng dòng cha (hỗ trợ khoá nhiều cột và khoá trỏ sang database/schema khác).
- **Editor ô theo kiểu dữ liệu** — cột ENUM có dropdown, cột SET có danh sách checkbox (MySQL/MariaDB và kiểu enum của PostgreSQL); cột DATE / DATETIME / TIMESTAMP / TIME có ô chọn ngày giờ kèm nút *Now*; khoá ngoại một cột có ô tra cứu bảng được tham chiếu, tìm kiếm được và hiện kèm một cột nhãn. Editor nào cũng ghi được NULL. Khi sửa ngày giờ, giá trị giữ nguyên định dạng và độ lệch múi giờ vốn có.
- **Giá trị nhị phân** — *Load file into cell…* nạp một file vào cột BLOB (tối đa 16 MB) hoặc cột text; *Save to file…* trong cell inspector ghi toàn bộ giá trị ra file (tự tải đủ giá trị nếu đang chỉ có bản xem trước). Sửa dòng giờ ghi được giá trị nhị phân đầy đủ; bản xem trước bị cắt vẫn bị từ chối.
- **Sắp xếp nhiều cột** — Shift+click header để thêm cột làm khoá sắp xếp tiếp theo (đánh số ▲1 ▼2); menu header có sắp xếp, *then by*, bỏ khỏi sắp xếp và xoá sắp xếp.
- **Ẩn cột** — chuột phải header → *Hide column*; một nhãn cho biết số cột đang ẩn và bấm để hiện lại.
- **Nhân bản dòng bỏ khoá** — sao chép một dòng nhưng để database tự cấp cột khoá chính và cột tự tăng. Cả hai lệnh nhân bản nay bỏ qua cột generated và `rowid` của SQLite.
- **SQL log** — một panel (nút *SQL log* trên thanh trạng thái, hoặc từ command palette) liệt kê mọi câu lệnh app gửi đi: thời điểm, thời gian chạy, số dòng và lỗi. Có thể lọc, chỉ xem lỗi, copy hoặc lưu thành script `.sql`, hoặc mở một dòng log trong tab query. Log chỉ nằm trong bộ nhớ và giữ 1000 dòng gần nhất.
- **`DELIMITER` trong script** — script MySQL/MariaDB đổi được ký tự kết thúc câu lệnh (`DELIMITER $$` … `DELIMITER ;`) để tạo procedure, function, trigger và event có thân chứa `;`, cả trong tab query lẫn *Run SQL file*.
- **Chạy câu lệnh hiện tại** — *Run current* (Ctrl+Shift+Enter) chỉ chạy câu lệnh tại con trỏ; câu lệnh viết dưới một DELIMITER riêng được chạy nguyên khối.
- **Run routine…** — chuột phải một procedure hoặc function (MySQL/MariaDB, PostgreSQL) để nhập tham số rồi mở câu gọi trong tab query; trên MySQL tham số OUT được đọc lại qua biến session. Function PostgreSQL có nhiều overload thì chọn được chữ ký.
- **Mẫu tạo đối tượng** — chuột phải database/schema → *New view / procedure / function / trigger / event…* mở sẵn câu CREATE trong tab query để sửa.
- **Create database…** — trên MySQL/MariaDB chọn character set và collation của chính server, trên PostgreSQL chọn encoding, template và LC_COLLATE; câu lệnh được hiện ra trước khi chạy.
- **Tìm text** — chuột phải database/schema → *Find text…* tìm một giá trị trong mọi bảng (tuỳ chọn cả view và cột không phải text): chứa, bắt đầu bằng hoặc khớp đúng, phân biệt hoa thường hoặc không. Kết quả hiện dần theo từng bảng kèm số dòng khớp, dừng được giữa chừng, và *Show rows* mở bảng đã lọc sẵn đúng các dòng khớp.
- **Sinh dữ liệu** — chuột phải bảng → *Generate data…* chèn dòng test: mỗi kiểu cột có bộ sinh riêng (số, decimal, ngày giờ, text trong giới hạn độ dài cột, giá trị ENUM/SET, UUID, JSON, nhị phân), tuỳ chỉnh tỉ lệ NULL, khoá ngoại trỏ tới dòng có sẵn, cột unique giữ không trùng, cột tự tăng/generated để database tự điền. Chèn theo lô 100 dòng, có xem trước và dừng được.
- **Sửa hàng loạt bảng** — chọn nhiều bảng rồi chuyển sang database khác (PostgreSQL: schema), đặt lại AUTO_INCREMENT, đổi storage engine, hoặc đổi/convert character set và collation (MySQL/MariaDB); câu lệnh được xem trước khi chạy.
- **Dung lượng object** — cây schema hiện dung lượng từng bảng (data + index) và tổng của từng database; *Overview & sizes* liệt kê mọi bảng và view với số dòng ước tính, dung lượng data, index, vùng trống, engine, collation và lần cập nhật cuối, sắp xếp được và có dòng tổng.
- **Thêm định dạng export** — bảng HTML, Markdown, XML và JSON Lines; SQL có thể viết dạng `INSERT IGNORE`, `REPLACE` (SQLite `INSERT OR …`, PostgreSQL `ON CONFLICT`), `UPDATE … WHERE khoá` hoặc `DELETE` + `INSERT`. Extended INSERT có tuỳ chọn số dòng mỗi câu, CSV chọn được dấu phân cách và dòng tiêu đề, và mọi định dạng dạng chữ có thể chép thẳng vào clipboard thay vì ra file (tối đa 20 MB).
- **Tuỳ chọn dump** — chọn bảng, view, routine, event và trigger; `DROP … IF EXISTS` hoặc `CREATE TABLE IF NOT EXISTS`; số dòng mỗi INSERT (mỗi câu giữ dưới 1 MB); bọc trong transaction; tắt kiểm tra khoá ngoại (MySQL/MariaDB, SQLite); bỏ `DEFINER` và `AUTO_INCREMENT=n` (MySQL/MariaDB); nén gzip (`.sql.gz`, *Run SQL file* đọc trực tiếp được); mỗi object một file vào một thư mục. Thân routine và trigger của MySQL được bọc trong `DELIMITER ;;` để dump chạy lại đúng như đã ghi.
- **Import CSV thông minh hơn** — tự nhận dấu phân cách (`,` `;` tab `|`) và encoding, có thể chọn tay (UTF-8, UTF-16, Windows-1252/1258, Shift_JIS, GBK, EUC-KR…); ô trống và `\N` có thể đọc thành NULL; tiêu đề tự khớp với cột, không phân biệt hoa thường, khoảng trắng và gạch dưới. Chế độ nhanh nạp bằng `COPY FROM STDIN` của PostgreSQL hoặc INSERT nhiều dòng (MySQL/MariaDB, SQLite), 5.000 dòng mỗi lô, và lỗi báo kèm số dòng trong file CSV.
- **Thư mục connection** — đặt thư mục cho connection (`Production/EU` là lồng nhau) để gom nhóm trên cây; thư mục thu gọn được và hiện số connection bên trong.
- **Startup script, query timeout, keep-alive** — tab *Advanced* mới của connection chứa SQL chạy trên mọi connection mới (ví dụ `SET time_zone = '+00:00'`), query timeout (MySQL `max_execution_time`, MariaDB `max_statement_time`, PostgreSQL `statement_timeout`) và chu kỳ ping (0 = tắt). Câu startup nào lỗi thì kết nối dừng lại, báo số thứ tự câu và lỗi của server.
- **Ẩn database** — mẫu có `*` và `?` ẩn database khỏi cây; menu connection hoặc dòng "N hidden — show" hiện lại.
- **Chứng chỉ client SSL** — connection MySQL/MariaDB và PostgreSQL có thể gửi chứng chỉ client kèm key.
- **Connection info…** — thời điểm mở kết nối, số câu đã gửi và số câu lỗi kèm tổng thời gian và câu chậm nhất (lấy từ SQL log), cùng version server, uptime và bảng mã.
- **Sửa biến server** — trong *Server monitor → Server info*, chọn biến, chọn `SET GLOBAL` / `SET PERSIST` (MySQL) hoặc `ALTER SYSTEM` / `ALTER DATABASE … SET` / `ALTER ROLE … SET` (PostgreSQL, sau đó `pg_reload_conf()`), xem câu lệnh rồi chạy. `DEFAULT` đưa biến về mặc định.
- **Flush…** (MySQL/MariaDB) — privileges, hosts, logs, binary logs, status, tables, user resources, query cache.
- **Tạo user / đổi mật khẩu** — *User management* tạo user và đổi mật khẩu của user đang chọn mà mật khẩu không bao giờ xuất hiện trong ô SQL; SQL log chỉ thấy `'********'`, còn PostgreSQL nhận verifier SCRAM-SHA-256 thay cho mật khẩu.
- **SQLite ATTACH** — gắn thêm file database khác vào connection SQLite (*Attach database…* hoặc tab *Advanced*). Mỗi file là một database riêng trên cây, có bảng, view, trigger, sửa dữ liệu, DDL, export và dump; *Detach database* gỡ ra. Việc gắn được áp cho mọi connection trong pool.

### Đã sửa
- Nhân bản dòng không còn bỏ mất các cột MySQL có default là biểu thức (`DEFAULT CURRENT_TIMESTAMP` được báo là `DEFAULT_GENERATED`, trước đây bị nhầm là cột generated).
- Export SQL và dump ghi giá trị nhị phân thành comment `/* n bytes */`, làm mất dữ liệu; nay ghi đầy đủ (`X'…'`, PostgreSQL `'\x…'::bytea`).
- Trên MySQL/MariaDB, chuỗi có dấu gạch chéo ngược (JSON có dấu nháy được escape, đường dẫn Windows) trong file export/dump bị sai khi restore; nay dấu gạch chéo ngược được escape.
- *Run SQL file* chạy mỗi câu trên connection nào đang rảnh trong pool, nên `SET FOREIGN_KEY_CHECKS = 0`, `PRAGMA` và `BEGIN … COMMIT` trong script không có tác dụng. Nay cả script chạy trên một connection riêng; khi dừng vì lỗi, transaction do script mở được rollback, còn các câu lỗi bị bỏ qua thì được đếm và báo lại.
- Trigger SQLite (`BEGIN …; … END`) bị cắt ở dấu `;` đầu tiên khi chạy từ script hoặc tab query.
- Lịch backup báo "ok" ngay khi dump bắt đầu, kể cả khi sau đó thất bại; nay ghi đúng kết quả thật.
- Export CSV không còn giữ cả file trong bộ nhớ trước khi ghi, và đĩa đầy được báo thành lỗi thay vì báo export xong.
- Editor của ô trong lưới không mở được: trang thiếu phần tử `#portal` mà glide-data-grid dùng để hiển thị editor (thư viện chỉ ghi lỗi ra console).
- *User management* đưa mật khẩu của user mới vào ô SQL sửa được, từ đó lọt vào lịch sử truy vấn và SQL log; mật khẩu hay tên user có `'` cũng làm hỏng câu lệnh. Tra quyền và mẫu GRANT nay cũng escape tên user và host.
- Lỗi cập nhật đổ cho "endpoint còn là placeholder" với mọi lỗi mạng và gọi chữ ký không khớp là "chưa cấu hình"; nay báo đúng là không tới được server, chưa có bản phát hành nào, hay bản cập nhật bị từ chối.

### Thay đổi
- *Copy as CSV / TSV / JSON / SQL INSERT* chuyển vào submenu *Copy selection as*.
- Unit test frontend (Vitest, `npm test`) nay chạy trong CI.
- Import CSV dùng chế độ nhanh khi engine hỗ trợ và đọc `\N` thành NULL; cả hai có thể tắt trong hộp thoại.
- Export SQL đặt tên bảng và cột trong dấu trích dẫn, và ghi boolean thành `1`/`0` trên MySQL/MariaDB và SQLite.
- Dump mặc định tắt kiểm tra khoá ngoại (MySQL/MariaDB, SQLite), để các bảng nạp theo thứ tự nào cũng được.
- Ping kiểm tra kết nối theo chu kỳ riêng của từng connection thay vì cố định 30 giây, và báo lỗi kèm nguyên nhân.
- Bật cập nhật trong app: bản release được ký và app đọc `latest.json` của bản phát hành mới nhất trên GitHub. Workflow release dừng ngay và nêu tên secret còn thiếu khi chưa có khoá ký, thay vì fail sau cả lượt build.

---

## [1.1.0] — 2026-08-30

Hoàn thành roadmap sau 1.0: query profiling, AI phong phú hơn, dashboard, API plugin, chia sẻ nhóm, cập nhật trong ứng dụng, và build cho macOS lẫn Linux.

### Đã thêm
- **Query plan trực quan** — nút **Profile** trong trình soạn SQL mở một tab plan: chạy `EXPLAIN` rồi vẽ kế hoạch dưới dạng cây, mỗi bước có thanh nhiệt thể hiện phần chi phí của riêng nó, và cảnh báo khi ước lượng số dòng của bộ tối ưu lệch hơn 10×. PostgreSQL và MySQL/MariaDB chạy được kèm `ANALYZE` để lấy thời gian đo thật (có xác nhận, vì lệnh sẽ thực sự chạy); SQLite hiển thị chiến lược truy cập. Nếu không nhận dạng được định dạng, ứng dụng hiển thị nguyên văn output.
- **Nhiều trực quan hóa hơn** — 8 loại biểu đồ (cột, cột ngang, cột chồng, đường, vùng, phân tán, tròn, vành khuyên) với lựa chọn **nhiều chuỗi dữ liệu**, cùng chế độ **Dashboard** đặt nhiều biểu đồ trên cùng một tập kết quả. Dashboard lưu theo từng tab và khôi phục cùng workspace.
- **AI chat** — hội thoại nhiều lượt ngay cạnh trình soạn thảo: hỏi rồi tinh chỉnh dần ("giờ gom theo tháng"). Mỗi lượt mang theo schema, câu lệnh đang mở và danh sách cột của kết quả gần nhất; SQL do mô hình đề xuất có thể đưa vào editor hoặc chạy ngay bằng một cú nhấp. Các lệnh sinh/giải thích/tối ưu một lượt nay cũng nhận namespace hiện tại và những bảng chưa được mô tả.
- **API plugin** — manifest JSON khai báo trong thư mục `plugins/` của ứng dụng, đóng góp snippet SQL, lệnh trong menu chuột phải của cây schema (với placeholder `{{table}}` / `{{fqtn}}` / `{{db}}` / `{{schema}}`) và formatter cột cho lưới kết quả (epoch, byte, thời lượng, JSON, boolean, hoa/thường). Manifest không chứa mã thực thi. Quản lý ở Settings → **Plugins**; xem [docs/PLUGINS.md](docs/PLUGINS.md).
- **Chia sẻ nhóm** — export cấu hình kết nối ra file JSON (không bao giờ kèm mật khẩu, passphrase SSH hay fingerprint host đã ghim) và import theo kiểu gộp hoặc tạo bản sao; export/import toàn bộ **workspace** — tab, mục yêu thích, snippet, lịch sao lưu, dashboard và tùy chọn — trừ khóa API AI.
- **Cập nhật trong ứng dụng** — Settings → **Updates** kiểm tra manifest phát hành đã ký, tải kèm tiến độ, cài đặt rồi khởi động lại. Bản mặc định dùng endpoint giữ chỗ và chưa có khóa ký; xem [docs/UPDATES.md](docs/UPDATES.md) để bật.
- **Build macOS và Linux** — CI chạy đủ bộ kiểm tra (typecheck, build, `cargo test`, Clippy) trên Windows, macOS và Ubuntu; workflow release theo tag tạo bộ cài cho cả ba (macOS Intel + Apple Silicon).

### Đã thay đổi
- Kho lưu credential chọn theo nền tảng: Windows Credential Manager, macOS Keychain, hoặc Secret Service trên Linux.
- Settings được chia thành các mục (General · AI SQL · Plugins · Sharing · Updates).
- Version ứng dụng nâng lên 1.1.0 trong `package.json`, `Cargo.toml` và `tauri.conf.json` (trước đó vẫn là `0.1.0` nên màn About hiển thị sai phiên bản).

---

## [1.0.0] — 2026-07-12

Bản phát hành ổn định đầu tiên. Bổ sung bộ tính năng nâng cao, hoàn thiện không gian làm việc và củng cố độ tin cậy trên nền bản beta v0.9.0.

### Đã thêm
- **Structure Sync** — so sánh hai schema cùng engine (thiếu / thừa / khác biệt) và áp script sinh ra (có thể sửa) lên đích với xác nhận hai bước.
- **Quản lý người dùng** — liệt kê user/role và grant của họ; sinh câu lệnh `CREATE USER` / `GRANT` vào preview.
- **Data transfer khác engine** — sao chép bảng giữa các engine khác nhau với ánh xạ kiểu tự động (bổ sung cho transfer cùng engine đã có ở 0.9.0).
- **Data compare** — so sánh hai bảng và xem các dòng thêm / xóa / thay đổi / giống nhau kèm câu lệnh đồng bộ sinh ra.
- **Biểu đồ kết quả inline** — trực quan hóa tập kết quả dưới dạng biểu đồ cột, đường hoặc tròn (một trục X so với một chuỗi Y) ngay trong khung kết quả.
- **Sao lưu theo lịch** — các tác vụ dump định kỳ chạy trong ứng dụng khi ứng dụng đang mở.
- **AI SQL** — sinh SQL từ ngôn ngữ tự nhiên, giải thích hoặc tối ưu một truy vấn, dùng Anthropic Claude (mặc định `claude-opus-4-8`) hoặc Google Gemini (mặc định `gemini-2.5-flash`); provider, model và API key được cấu hình trong Settings và lưu cục bộ.
- **Command palette** (`Ctrl+K`) để nhảy tới bảng, tab, kết nối và kích hoạt hành động.
- **Yêu thích** — ghim các bảng, view và collection hay dùng.
- **Khôi phục không gian làm việc** — các tab đang mở được nhớ giữa các phiên, với reconnect inline cho tab cần kết nối trực tiếp.
- **Hộp thoại Settings** — batch size, giới hạn dòng mặc định, cỡ chữ editor và bật/tắt hộp thoại xác nhận.
- **Giao diện sáng** bên cạnh giao diện tối sẵn có.
- Quy trình tích hợp liên tục (kiểm tra kiểu, build, `cargo test`, Clippy) trên Windows.

### Đã sửa
- Giá trị văn bản và nhị phân lớn (> 4 KB) không còn bị cắt bớt khi export, dump và data transfer; giá trị đầy đủ được stream đúng cách.
- Kiểu cột PostgreSQL giữ được length/precision khi định nghĩa được tái tạo.

---

## [0.9.0] — 2026-06-21

Các tính năng cho người dùng nâng cao, đưa công cụ lên ngang tầm các client database lâu đời.

### Đã thêm
- **Nâng cấp lưới & editor** — sắp xếp theo header, lọc từng cột, `COUNT(*)` tổng số dòng, sao chép vùng chọn dạng CSV/TSV/JSON/SQL `INSERT`, menu ngữ cảnh cell/dòng (Set NULL, nhân bản, xóa), cell inspector nâng cấp (xem hex, nhận diện ảnh, tải giá trị đầy đủ), tìm trong kết quả (`Ctrl+F`), find & replace trong editor, **Format SQL**, lưu ra `.sql` (`Ctrl+S`), và snippet dùng lại được.
- **SSH tunnel** (thuần Rust `russh`) với xác thực bằng mật khẩu hoặc private key và ghim host‑key theo cơ chế tin‑cậy‑lần‑đầu.
- **SSL/TLS** theo từng engine (`disabled` / `preferred` / `required` / `verify‑ca`) với chứng chỉ CA tùy chọn.
- **Đối tượng database** — view, procedure, function, trigger và event trong cây; xem và sửa định nghĩa; thao tác bảng (rename, truncate, drop, duplicate); và thông tin bảng (số dòng, kích thước, engine).
- **Nhiều tập kết quả** — mỗi câu lệnh trong script trả về một kết quả, duyệt qua các sub‑tab `Result 1…N · Messages`.
- **EXPLAIN** — bọc câu lệnh hiện tại trong lệnh xem plan phù hợp với engine.
- **Giám sát server** — danh sách process trực tiếp có kill, biến/trạng thái server, và thao tác bảo trì (`ANALYZE` / `OPTIMIZE` / `VACUUM` / `REINDEX`).
- **Dump & restore** — dump một database (cấu trúc và/hoặc dữ liệu) ra file `.sql`, và restore file `.sql` theo từng câu lệnh với tiến độ và tùy chọn dừng‑khi‑lỗi.
- **Data transfer cùng engine** giữa các kết nối.
- **Export Excel (`.xlsx`)** cho tập kết quả và bảng.

---

## [0.8.0] — 2026-06-11

Bản lõi ban đầu: một client database đa engine hoạt động được.

### Đã thêm
- **Năm engine** — MySQL/MariaDB, PostgreSQL, SQLite, MongoDB, Redis.
- **Trình quản lý kết nối** — tạo, sửa, xóa và test profile kết nối; mật khẩu lưu trong Windows Credential Manager (không bao giờ trên đĩa).
- **Cây schema** — database/schema → bảng/view/collection, với mở rộng lười.
- **SQL editor** — CodeMirror 6 với tô sáng theo dialect, autocomplete dựa trên schema, chạy vùng chọn hoặc cả script (`Ctrl+Enter`), và nhiều tab.
- **Lưới kết quả** — vẽ bằng canvas (`glide-data-grid`) với phân trang cursor phía backend và cell inspector cho giá trị dài/JSON/nhị phân.
- **Sửa dữ liệu inline** — sửa cell và chèn/xóa dòng; mọi thay đổi được preview dạng SQL trước khi chạy trong một transaction; bảng không có khóa ở chế độ chỉ‑đọc (SQLite dùng `rowid`).
- **MongoDB** — duyệt collection, `find`/`aggregate` với Extended JSON, và sửa document (`replaceOne`), chèn/xóa.
- **Redis** — trình duyệt key `SCAN` (không bao giờ `KEYS *`), viewer/editor theo type (string/hash/list/set/zset/stream), trình sửa TTL và console lệnh thô.
- **Export** — CSV / JSON / SQL `INSERT`, stream trong Rust với tiến độ và hủy.
- **Import CSV** — với preview ánh xạ cột và chèn theo batch trong một transaction.
- **Table designer** — cột, index và khóa ngoại; DDL sinh theo dialect (SQLite rebuild khi cần), luôn được preview.
- **ERD** — sơ đồ tự động bố cục (React Flow + `elkjs`) với export PNG.
- **Lịch sử truy vấn**, **filter bar**, **health ping**, **lưu trạng thái cửa sổ**, phím tắt, và bộ cài NSIS/MSI.

---

[1.5.1]: #151--2026-12-24
[1.5.0]: #150--2026-12-24
[1.4.0]: #140--2026-12-24
[1.3.0]: #130--2026-12-24
[1.2.0]: #120--2026-12-24
[1.1.0]: #110--2026-08-30
[1.0.0]: #100--2026-07-12
[0.9.0]: #090--2026-06-21
[0.8.0]: #080--2026-06-11
