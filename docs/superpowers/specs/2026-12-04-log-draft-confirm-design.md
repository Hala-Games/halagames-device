# Log draft + confirm

Thiết kế, 04/12/2026. Thay đổi nhỏ trên tính năng log đã có.

## Ý định

Game client gửi log ngay khi sự kiện xảy ra, nhưng lúc đó chưa biết bản ghi có
đáng giữ hay không. Cho nó gửi ở chế độ **draft**, rồi trong 5 phút tự quyết
định: xoá đi, hoặc chốt lại thành chính thức.

## Vì sao

Lý do duy nhất biện minh được việc "gửi trước rồi rút lại" là **client có thể
chết giữa đường**. Nếu chỉ là "chưa quyết định xong" thì cách rẻ hơn là giữ dữ
liệu trong bộ nhớ và gửi một lần lúc đã biết — không cần tính năng này. Nhưng
game crash thì confirm không bao giờ tới, mà crash lại đúng là lúc bản ghi đáng
đọc nhất.

Hệ quả: **hết 5 phút mà không ai confirm thì giữ, không xoá.** Đây là quyết
định của người yêu cầu và nó cũng là thứ làm cho thiết kế rẻ — xem Approaches.

Hệ quả thứ hai: "client không trả lời" là một **tín hiệu**, không phải lỗi. Nó
nói rằng client chết trước khi kịp quyết định. Trong tab Logs nó phải phân biệt
được với "client đã xác nhận giữ".

## Goals

- `POST /api/logs` nhận thêm field `draft` tuỳ chọn.
- Một API cho client chốt `keep` hoặc `delete` trong vòng 5 phút.
- Hết 5 phút, draft tự thành chính thức, không cần job nền nào.
- Tab Logs phân biệt được 4 trạng thái, trong đó "client không trả lời" nổi bật.
- Client hiện tại không phải sửa gì.

## Non-goals

- Không có job nền, cron, hay queue.
- Không có nút confirm/delete phía admin. Confirm là việc của client.
- Không thêm filter "chỉ xem draft" vào tab Logs. Thêm sau nếu thực sự cần.
- Không đổi retention: 14 ngày áp cho mọi trạng thái.
- Không xoá object trên R2 khi `delete`. Lifecycle rule dọn trong 14 ngày.

## Anti-goals

Thiết kế nào làm **client crash bị mất log** là thất bại, dù chạy đúng spec.
Đó là cả lý do tồn tại của tính năng.

Thiết kế nào cần một timer cho từng bản ghi cũng là thất bại: Vercel không có
thứ đó, và Hobby plan chặn cron dày hơn 15 phút.

## Constraints

- **Không có timer.** Vercel không gọi lại sau 5 phút cho một row. Hobby plan:
  cron tối thiểu 15 phút, jitter luôn 15 phút.
- **D1 qua REST, không có Worker.** Không dùng được Sessions API, Durable
  Objects, hay alarm.
- **D1 free tier: 100.000 row written/ngày.** `INSERT`/`UPDATE`/`DELETE` đều
  tính. Mỗi log được confirm tốn 2 row written thay vì 1.
- **Function chạy ở `iad1`, D1 ở APAC.** Mỗi lần gọi confirm là một vòng qua
  Thái Bình Dương.
- Client phải đợi response `201` để lấy `id`, nên ingest dạng draft **không
  còn fire-and-forget được**. Log thường thì vẫn fire-and-forget như cũ.

## Approaches

**A. Cột `draft` + API confirm hai action.** Đã chọn.

Cờ `draft` cộng `created_at` là đủ: chỗ nào đọc log thì tự suy ra draft đã hết
hạn hay chưa. Cờ tự hết hiệu lực, nên không cần job nền — đây là điều mà mặc
định "giữ" mở ra. Cửa sổ 5 phút nằm trong `WHERE` của câu `UPDATE`/`DELETE`,
nên không có race giữa confirm và hết hạn.

Giá: thêm 2 cột, thêm 1 endpoint, thêm 1 row written mỗi log được confirm.

**B. Không thêm cột, cho xoá mọi log trong 5 phút đầu.** Không chọn.

Ít code hơn một nửa, không đổi schema. Nhưng mất phân biệt "client xác nhận
giữ" với "client không trả lời", và luật 5 phút tự áp cho cả log không phải
draft — client mất cách đánh dấu "bản ghi này tạm thời". Người yêu cầu chọn A
sau khi thấy phân biệt đó.

**C. Job nền flip `draft → 0`.** Loại.

Hobby chặn cron dày hơn 15 phút, cộng jitter 15 phút, nên 5 phút là bất khả
thi. Và mỗi lần chạy nó `UPDATE` một loạt row, tốn row written vô ích so với
cách suy ra lúc đọc.

**D. Draft chỉ nằm trên R2, confirm mới `INSERT` row D1.** Loại.

Client crash thì không ai `INSERT`, tức là phá đúng cái use case mà tính năng
này tồn tại vì nó.

## Thiết kế

### Schema

```sql
ALTER TABLE logs ADD COLUMN draft        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE logs ADD COLUMN confirmed_at INTEGER;
```

`draft = 1` nghĩa là "được gửi ở dạng draft", không phải "đang là draft" — giá
trị này không bao giờ đổi lại sau khi ghi. `confirmed_at` là epoch ms, set khi
client gọi `keep`.

Row cũ: `draft = 0`, `confirmed_at = NULL` → log thường. Đúng.

Không thêm index. Listing filter theo `game_id`/`level_id`/`type` +
`created_at` như cũ; trạng thái draft chỉ để hiển thị, không để filter.

`schema.sql` là SSOT cho DB mới; DB đang chạy phải apply hai câu `ALTER` ở trên
bằng tay.

### Bốn trạng thái, suy ra lúc đọc

| `draft` | `confirmed_at` | tuổi | `state` |
|---|---|---|---|
| 0 | — | — | `official` |
| 1 | có | — | `confirmed` |
| 1 | NULL | < 5 phút | `pending` |
| 1 | NULL | ≥ 5 phút | `unanswered` |

Không lưu trạng thái thứ ba nào. `list()` và `detail()` trả thêm `state`, và
`pending` trả thêm số ms còn lại để UI đếm ngược.

### Ingest

`POST /api/logs` nhận thêm `draft`, tuỳ chọn:

```json
{"content": "...", "gameId": "tlmn", "levelId": "lv_12", "type": "crash", "draft": 1}
```

Nhận `1`, `true`, `0`, `false`, hoặc thiếu hẳn. Kiểu khác → `400`. Thiếu thì
coi như `0`, nên client hiện tại không phải sửa gì.

Response `201` thêm `state`. Client phải giữ `id` nếu định confirm.

### Confirm

```
POST /api/logs/<id>/confirm
x-api-key: <LOG_INGEST_KEY>
content-type: application/json

{"action": "keep"}
{"action": "delete"}
```

Rewrite trong `vercel.json`: `/api/logs/:id/confirm` → `/api/logs-confirm?id=:id`,
đặt **trước** rule `/api/logs/:id`.

Auth bằng `x-api-key`, giống ingest — cùng một client gọi. Không bắt buộc
`content-type` như `POST /api/admin`, vì browser không gửi được header
`x-api-key` cross-origin nên không có đường CSRF.

SQL, cửa sổ nằm trong `WHERE`:

```sql
-- keep
UPDATE logs SET confirmed_at = ?2
 WHERE id = ?1 AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?3;
-- delete
DELETE FROM logs
 WHERE id = ?1 AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?3;
```

`?3` là `now - 5 phút`.

Khi `meta.changes = 1` → `200`. Khi `= 0`, chạy thêm một
`SELECT draft, confirmed_at, created_at FROM logs WHERE id = ?` để nói đúng lý
do:

| tình huống | mã | `error` |
|---|---|---|
| không có row | `404` | `not found` |
| `draft = 0` | `409` | `not a draft` |
| `confirmed_at` đã có | `409` | `already confirmed` |
| quá 5 phút | `409` | `confirm window closed` |

Id sai format UUID v4 → `404` trước khi tốn query, dùng lại `UUID_RE` đang có
trong `lib/logs.ts`.

### Tab Logs

Thêm một cột `trạng thái`. `official` để trống cho đỡ nhiễu; ba cái còn lại có
nhãn, và `unanswered` là cái cần nổi bật nhất vì nó thường là log đáng đọc:

```
Thời gian            gameId  levelId  type    trạng thái
2026-12-04 10:31:02  tlmn    lv_12    crash   ⏳ draft (còn 3p)
2026-12-04 10:24:40  tlmn    lv_12    crash   ⚠ client không trả lời
2026-12-04 10:19:11  tlmn    lv_08    desync  ✓ client xác nhận giữ
2026-12-04 09:58:30  tlmn    lv_03    net     
```

Draft **vẫn hiện trong listing và vẫn bấm Replay được** ngay trong 5 phút. Ẩn
đi thì đúng lúc cần xem nhất lại không thấy, và Replay trên bản ghi vừa tạo sẽ
404. `GET /api/logs/:id/raw` không đổi.

### Để lại cho người làm

- Chỗ đặt endpoint: file riêng `api/logs-confirm.ts`, cùng kiểu với
  `api/logs-raw.ts`.
- Tên hằng số và chỗ đặt `DRAFT_WINDOW_MS = 5 * 60 * 1000` trong `lib/logs.ts`.
- Cách đếm ngược ở UI: tự chọn, miễn không set interval chạy mãi.
- Test: happy path của cả hai action, cả bốn trạng thái, cả bốn mã lỗi, và một
  test chứng minh confirm quá hạn không sửa được row.
