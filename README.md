# halagames-device

Hai tính năng, một project Vercel, một trang admin hai tab:

1. **Device lists** — lấy Android device từ Google, phân loại theo keyword marketing name, ghi JSON lên **Cloudflare R2**.
2. **Logs** — nhận log từ game client, nội dung vào **R2** (`logs/**`), metadata vào **Cloudflare D1** để listing / filter / sort.

Compute chạy trên Vercel (không bị cap 10ms CPU như Cloudflare Workers Free), storage vẫn là Cloudflare.

## Luồng

1. Vercel Schedule 2 lần/ngày (`0 8,20 * * *`, timezone `Asia/Ho_Chi_Minh`) gọi `api/refresh.ts`.
2. Tải `https://storage.googleapis.com/play_public/supported_devices.csv` (UTF-16LE, ~54.7k dòng).
3. Với mỗi list (`flagship`, `expensive`, `bad`): `Marketing Name` khớp keyword → lấy `Model`.
4. Ghi `devices.json` lên R2. Chỉ ghi khi fetch OK + header CSV đúng + ≥ 30000 dòng; lỗi thì giữ file cũ nguyên vẹn.

## Cách khớp keyword

Mặc định keyword phải **kết thúc ở ranh giới từ**: ký tự ngay sau keyword không được là chữ hoặc số.

| keyword | khớp | không khớp |
|---|---|---|
| `Galaxy A5` | `Galaxy A5`, `Galaxy A5 (2016)`, `Galaxy A5(2017)` | `Galaxy A50`, `Galaxy A56 5G` |
| `Galaxy Fold` | `Galaxy Fold`, `Galaxy Fold 5G` | `Galaxy Folder`, `Galaxy Folder2` |
| `Galaxy S22` | `Galaxy S22`, `Galaxy S22+`, `Galaxy S22 Ultra` | `Galaxy S220` |
| `Pixel` | `Pixel 10 Pro` | `Pixelbook` |

Thêm hậu tố `*` để quay lại khớp-chứa, dùng cho cả một series:

| keyword | khớp thêm |
|---|---|
| `Galaxy Tab S*` | `Galaxy Tab S10 Ultra`, `Galaxy Tab S11` (176 model, nếu không có `*` chỉ còn 7) |
| `Galaxy Note*` | `Galaxy Note10+`, `Galaxy Note20 Ultra` (243 model, không `*` còn 76) |
| `Galaxy Z Flip*` | `Galaxy Z Flip3 5G` … `Flip8` (75 model, không `*` còn 14) |

`DEFAULT_KEYWORDS` trong `lib/match.ts` chỉ đặt `*` ở 3 keyword: `Galaxy Note*`, `Galaxy Tab S*`, `Galaxy Z Flip*`. Các keyword có số (`Xiaomi 11`, `Find X8`, `Galaxy S22`…) **không** có `*`, nên `Xiaomi 11T`, `Xiaomi 15T`, `Find X8s` không vào list — bỏ `*` theo đúng ý "chỉ Ultra/Pro mới vào".

Số liệu hiện tại (CSV live 54746 dòng): flagship 305, expensive 1413, bad 15 model.

Nếu muốn 3 keyword kia cũng chặt như vậy thì xoá `*`, nhưng sẽ mất nhiều: `Galaxy Note` 243 → 76, `Galaxy Tab S` 176 → 7, `Galaxy Z Flip` 75 → 14 model (vì tên là `Galaxy Note20 Ultra`, `Galaxy Tab S10 Ultra`, `Galaxy Z Flip5` — số dính liền keyword).

## Output `devices.json`

```json
{
  "generatedAt": "2026-12-02T10:51:53.765Z",
  "trigger": "cron",
  "source": "https://storage.googleapis.com/play_public/supported_devices.csv",
  "csvRows": 54746,
  "counts": { "flagship": 305, "expensive": 1413, "bad": 15 },
  "keywords": { "flagship": ["..."], "expensive": ["..."], "bad": ["..."] },
  "flagship": ["SM-S901E", "..."],
  "expensive": ["..."],
  "bad": ["SM-A135F", "..."]
}
```

`generatedAt` chỉ nhảy khi chạy thành công → client đọc field này là biết worker còn sống. `last-run.json` trên R2 giữ cả lần chạy lỗi (`ok: false`, `error`).

## Endpoint

| Route | Auth | Việc |
|---|---|---|
| `GET /devices.json` | không | stream từ R2, CDN cache `s-maxage=300` |
| `GET /` | Basic | trang admin sửa 3 list |
| `GET /api/admin?action=state` | Basic | keyword hiện tại + kết quả lần chạy cuối |
| `GET /api/admin?action=preview` | Basic | số model khớp của từng keyword (phát hiện keyword chết) |
| `POST /api/admin` | Basic | `{action:"add"\|"delete", list, keyword}` hoặc `{action:"run"}` |
| `api/refresh.ts` | — | target của Schedule, không có URL public |
| `POST /api/logs` | `x-api-key` | ingest log: `{content, gameId, levelId, type, draft?, id?}` |
| `GET /api/logs` | Basic | listing: `page`, `limit`, `sort`, `gameId`, `levelId`, `type` |
| `GET /api/logs/:id` | Basic | metadata + nội dung đọc lại từ R2 (rewrite sang `?id=`) |
| `GET /api/logs/:id/raw` | **không** | body thuần cho `?replay_data=`, kèm CORS header |
| `POST /api/logs/:id/confirm` | `x-api-key` | chốt một draft: `{action:"keep"\|"delete"}` |

Keyword lưu trên R2 ở `keywords.json`; R2 strongly consistent nên ghi xong đọc lại ra ngay. R2 chưa có `keywords.json` → dùng `DEFAULT_KEYWORDS`. Xoá hết keyword của một list thì list đó rỗng, defaults không sống lại.

`POST /api/admin` đọc-sửa-ghi cả list, nên hai người sửa cùng lúc có thể mất một thay đổi. Một admin thì không sao.

Auth = HTTP Basic, chỉ check password (user bỏ qua) bằng `crypto.timingSafeEqual`. POST bắt buộc `content-type: application/json` để browser không replay credential từ site khác.


## Logs

### Luồng

Game client `POST /api/logs` với header `x-api-key` → ghi nội dung lên R2 → insert metadata vào D1.

```
logs/{gameId}/{YYYY-MM-DD}/{uuid}.txt
```

Một cấp `gameId` rồi một cấp ngày, nên mở R2 ra xem theo game không bị lẫn. Prefix `logs/` cố định để lifecycle rule bám vào.

Ghi R2 trước, D1 sau. R2 lỗi thì không có row rác; D1 lỗi thì object mồ côi, 14 ngày sau lifecycle tự xoá.

### Bảng D1

`schema.sql`: `id`, `r2_key`, `game_id`, `level_id`, `type`, `draft`, `confirmed_at`, `created_at` (epoch millisecond). Index dẫn đầu bằng `created_at` vì mọi truy vấn đều sort theo thời gian; thêm `(game_id, created_at)`, `(level_id, created_at)`, `(type, created_at)` cho filter. `draft` và `confirmed_at` không có index: trạng thái chỉ để hiển thị, không để filter.

### Dọn D1

Không có schedule riêng. 5% số request ghi sẽ chạy `DELETE FROM logs WHERE created_at < ?` với mốc 14 ngày (`lib/logs.ts`, `CLEANUP_PROBABILITY`). Lỗi dọn không làm fail request ingest.

Ở ~1000 log/ngày bảng dừng quanh 14.000 dòng. Listing còn thêm `created_at >= cutoff` nên row sót cũng không hiện ra, không bao giờ click vào một log mà R2 đã xoá.

### Giới hạn và kiểm tra đầu vào

| thứ | giới hạn | lý do |
|---|---|---|
| `content` | 32 KiB | spec ~5KB; cap để key bị lộ không nhồi được file lớn |
| `gameId`, `levelId`, `type` khi ingest | `[A-Za-z0-9._-]`, ≤ 64 ký tự, bắt buộc | `gameId` đi vào R2 key, chặn `/` và `..` |
| chuỗi filter | pattern sau escape ≤ 50 byte | [D1 cap LIKE pattern ở 50 byte](https://developers.cloudflare.com/d1/platform/limits/); dài hơn thì trả 400 thay vì để D1 fail |
| `limit` | 1–100, mặc định 20 | |
| `sort` | chỉ `asc`/`desc` | whitelist, không nội suy vào SQL |

Filter dùng `LIKE ? ESCAPE '\'` và escape `%` `_` `\` trong input, nên gõ `100%` là tìm chuỗi `100%` chứ không thành wildcard. Giới hạn 50 byte tính theo **byte** nên tiếng Việt có dấu hết chỗ nhanh hơn; ô input đặt `maxlength=40` để dùng bình thường không chạm trần.

### Phân trang

Offset (`page` + `LIMIT/OFFSET`) kèm `COUNT(*)`, hai câu gộp vào một D1 batch nên chỉ 1 round trip. Bảng ~14k dòng thì offset không thành vấn đề; nếu sau này giữ lâu hơn thì đổi sang cursor theo `created_at`.


## Gửi log từ game client

```
POST https://halagames-device.vercel.app/api/logs
x-api-key: <LOG_INGEST_KEY>
content-type: application/json

{"content": "...", "gameId": "tlmn", "levelId": "lv_12", "type": "crash"}
```

Bốn field đầu bắt buộc, `draft` tuỳ chọn.

| field | kiểu | giới hạn |
|---|---|---|
| `content` | string | không rỗng, ≤ 32768 byte UTF-8 (~32 KiB) |
| `gameId` | string | `[A-Za-z0-9._-]`, ≤ 64 ký tự |
| `levelId` | string | `[A-Za-z0-9._-]`, ≤ 64 ký tự |
| `type` | string | `[A-Za-z0-9._-]`, ≤ 64 ký tự |
| `draft` | `1` \| `true` \| `0` \| `false` | tuỳ chọn, thiếu thì coi như `0`. Kiểu khác (kể cả chuỗi `"1"`) → `400` |
| `id` | UUID | tuỳ chọn, thiếu thì server tự sinh. Không phải UUID → `400`. Đã tồn tại → `409`, không ghi gì |

Ba field `gameId`/`levelId`/`type` không nhận khoảng trắng, `/`, tiếng Việt có dấu hay ký tự lạ. Sai một field là cả request bị từ chối, không có log nào được ghi. `type` là chuỗi tự do, không phải enum: client tự quy ước (`crash`, `net_error`, `desync`…), miễn hợp regex.

Thành công trả `201`:

```json
{"id":"<uuid>","gameId":"tlmn","levelId":"lv_12","type":"crash","createdAt":1764745200000,
 "r2Key":"logs/tlmn/2026-12-03/<uuid>.txt","state":"official"}
```

Thất bại trả `400 {"error":"..."}` (sai input) hoặc `401` (sai/thiếu `x-api-key`). Log giữ **14 ngày** rồi tự xoá.

### `id` do client tự sinh

Client gửi kèm `id` (UUID) thì server ghi đúng id đó; không gửi thì server tự sinh. Mục đích: client vẫn
biết `id` để gọi confirm **dù response không về tới nó**.

Id trùng trả `409 {"error":"duplicate id"}` và **không ghi gì cả**.

Hai thứ ở đây là bắt buộc, không phải cho gọn:

- **Phải validate đúng format UUID.** `id` đi vào R2 key (`logs/{gameId}/{ngày}/{id}.txt`), nên một giá
  trị như `../../devices` sẽ thoát khỏi prefix `logs/`. Sai format trả `400`.
- **`INSERT` chạy trước khi ghi R2**, ngược với thứ tự cũ. Vì client chọn được `id`, ghi R2 trước nghĩa là
  một `id` trùng sẽ **ghi đè body của log đang giữ id đó** trước khi `INSERT` kịp từ chối. `INSERT OR
  IGNORE` trả `changes: 0` là tín hiệu trùng, không cần parse error text.

Đánh đổi của thứ tự mới: nếu `INSERT` xong mà ghi R2 lỗi thì còn lại một row không có body — detail view
báo `body expired`, một trạng thái **nhìn thấy được**. Thứ tự cũ để lại body trên R2 mà không row nào trỏ
tới, tức là không ai biết nó tồn tại. Cái nhìn thấy được thì tốt hơn.

`id` được hạ về chữ thường, vì primary key TEXT của SQLite phân biệt hoa thường — cùng một UUID viết hai
kiểu sẽ thành hai row khác nhau.

### `draft` và trạng thái

Gửi `draft: 1` nghĩa là "ghi tạm": trong **5 phút** client có thể gọi
[confirm](#xac-nhan-hoac-xoa-mot-draft) để xoá nó hoặc chốt nó lại. Hết 5 phút mà không ai gọi thì nó
thành chính thức — mặc định là **giữ**, không phải mất, vì client crash thì confirm không bao giờ tới
mà đó lại đúng là lúc bản ghi đáng đọc nhất.

`state` trả về trong response và trong listing, suy ra lúc đọc chứ không lưu:

| `state` | nghĩa |
|---|---|
| `official` | log thường, không gửi dạng draft |
| `pending` | draft còn trong cửa sổ 5 phút, kèm `confirmMsLeft` là số ms còn lại |
| `confirmed` | client đã gọi `keep` |
| `unanswered` | draft hết 5 phút mà client không trả lời — thường là nó đã chết |

Log thường vẫn gọi fire-and-forget được. **Draft thì không**: muốn confirm thì phải đợi response `201`
để lấy `id`.

### Xác nhận hoặc xoá một draft

```
POST https://halagames-device.vercel.app/api/logs/<id>/confirm
x-api-key: <LOG_INGEST_KEY>
content-type: application/json

{"action": "keep"}      → chốt lại, state thành `confirmed`
{"action": "delete"}    → xoá row, log biến mất
```

Thành công trả `200 {"id":"<id>","action":"keep"}`.

Cửa sổ 5 phút nằm ngay trong `WHERE` của câu `UPDATE`/`DELETE`, không phải một phép so sánh thời gian ở
tầng app, nên confirm đến đúng lúc cửa sổ đóng không thể thắng một cuộc đua nào. `confirmed_at IS NULL`
làm `keep` lần hai thành vô hiệu thay vì ghi đè lần đầu, và `draft = 1` là thứ chặn một `delete` đi lạc
xoá mất log thật.

Khi câu lệnh không sửa được row nào, server chạy thêm một `SELECT` để nói đúng lý do — client tích hợp
cần biết mình sai ở đâu, mà read là phía rẻ của quota D1:

| mã | `error` | nghĩa |
|---|---|---|
| `400` | `action must be 'keep' or 'delete'` | thiếu `action` hoặc sai giá trị |
| `401` | `unauthorized` | sai/thiếu `x-api-key` |
| `404` | `not found` | không có log id đó, hoặc id sai format UUID |
| `409` | `not a draft` | log đó gửi không phải dạng draft, nên không chốt/xoá được |
| `409` | `already confirmed` | đã `keep` rồi |
| `409` | `confirm window closed` | quá 5 phút, log đã thành chính thức |

`delete` chỉ xoá row D1. Body trên R2 để lifecycle rule dọn trong 14 ngày — route `/raw` tra D1 trước
nên body thành không truy cập được ngay.

Gọi fire-and-forget, đừng chặn gameplay và đừng retry nhiều: `400` retry bao nhiêu lần cũng sai. Mỗi log là một row D1, trần free tier là 100.000 row ghi/ngày, nên đừng log mỗi frame — chỉ log sự kiện đáng điều tra.

Unity:

```csharp
using System.Text;
using UnityEngine;
using UnityEngine.Networking;

const string LOG_URL = "https://halagames-device.vercel.app/api/logs";
const string LOG_KEY = "<LOG_INGEST_KEY>";

[System.Serializable]
class LogBody { public string content, gameId, levelId, type; }

public static void SendLog(string content, string gameId, string levelId, string type)
{
    var body = new LogBody { content = content, gameId = gameId, levelId = levelId, type = type };
    var req = new UnityWebRequest(LOG_URL, "POST")
    {
        uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(JsonUtility.ToJson(body))),
        downloadHandler = new DownloadHandlerBuffer(),
        timeout = 10,
    };
    req.SetRequestHeader("content-type", "application/json");
    req.SetRequestHeader("x-api-key", LOG_KEY);
    var op = req.SendWebRequest();
    op.completed += _ =>
    {
        if (req.result != UnityWebRequest.Result.Success)
            Debug.LogWarning($"log failed {req.responseCode} {req.downloadHandler.text}");
        req.Dispose();
    };
}
```

`LOG_INGEST_KEY` nằm trong build client nên coi như đã lộ. Nó chỉ cho phép ghi, không đọc được log của ai. Đừng dùng lại key này cho việc gì khác.

Xem log ở `https://halagames-device.vercel.app/#logs`, tab **Logs**, đăng nhập bằng `ADMIN_PASSWORD` (user để trống).


## Nút Replay

Mỗi dòng trong tab **Logs** có nút `Replay`, mở tab mới tới:

```
https://devices.hala-remote.com/webgames/BusBlockOut/index.html?mode=replay&replay_data=<raw url>
```

`<raw url>` là `https://halagames-device.vercel.app/api/logs/<id>/raw`, đã `encodeURIComponent` vì nó đi trong query.

Bucket R2 vẫn private. Body được stream qua `api/logs-raw.ts` chứ không để browser đọc R2, nên **không cần set CORS trên bucket** — CORS header do function tự trả, allow origin `https://devices.hala-remote.com`.

Route này **không có auth**: trang game là origin khác, không gửi được Basic credential. Nghĩa là ai biết log id thì đọc được log đó. Id là UUID v4 ngẫu nhiên và chỉ phát ra từ listing đã đăng nhập, nên không đoán được, nhưng link đã copy ra ngoài thì coi như công khai cho tới khi log hết 14 ngày.

Hai thứ route này **không** làm: id sai format → 404 trước khi tốn một query D1; và R2 key luôn lấy từ row trong D1, không bao giờ từ caller, nên không thể trỏ nó sang `keywords.json` hay `devices.json`.


## Debug request lỗi

Mọi response 4xx/5xx đều được build qua `json()`/`unauthorized()` trong `lib/auth.ts`, và chỗ đó ghi một dòng `console.warn`:

```
[http 400] {"error":"type allows only A-Z a-z 0-9 . _ -"}
[http 401] basic auth missing or wrong
[http 502] {"error":"missing env D1_DATABASE_ID"}
```

Vercel tự log method + path + status cho mỗi invocation rồi, nên dòng này chỉ bổ sung **lý do** — hai thứ nằm cùng một invocation trong Runtime Logs.

Xem ở Vercel dashboard → project → **Logs**, hoặc:

```bash
vercel logs halagames-device.vercel.app
```

Chỉ log status và body lỗi của chính mình. **Không log header và không log request body** — đó là nơi chứa `x-api-key` và `Authorization`. Nếu sau này cần thêm field vào log, đừng thêm từ hai nguồn đó.

Hobby plan giữ runtime log rất ngắn (vài giờ) và không có Observability Plus, nên đây là để debug lúc tích hợp, không phải để audit lâu dài.


## Setup

R2 (Cloudflare dashboard → R2):

```bash
# bucket
npx wrangler r2 bucket create halagames-device
```

Tạo R2 API token (dashboard → R2 → Manage API Tokens, quyền Object Read & Write cho bucket này).

D1:

```bash
npx wrangler d1 create halagames-logs          # in ra database_id
npx wrangler d1 execute halagames-logs --remote --file=schema.sql
```

> **DB đã tồn tại thì lệnh trên không làm gì cả.** Mọi statement trong `schema.sql` đều là `IF NOT EXISTS`,
> nên thêm cột vào bảng đang chạy phải dùng `ALTER` riêng. Danh sách migration nằm trong comment đầu
> `schema.sql`. Chạy migration **trước** khi deploy code đọc cột mới:
>
> ```bash
> npx wrangler d1 execute halagames-logs --remote \
>   --command "ALTER TABLE logs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;"
> npx wrangler d1 execute halagames-logs --remote \
>   --command "ALTER TABLE logs ADD COLUMN confirmed_at INTEGER;"
> npx wrangler d1 execute halagames-logs --remote \
>   --command "SELECT name FROM pragma_table_info('logs');"   # kiểm tra
> ```
>
> Deploy trước khi migrate là đường **mất log**: `ingest` ghi body xuống R2 rồi mới `INSERT`, nên trong
> khoảng đó mỗi log đều được ghi, `INSERT` fail, và vì không có row nào thì `/raw` trả null — body nằm
> trên R2 suốt 14 ngày mà không ai đọc được.

Tạo thêm một Cloudflare API token (dashboard → My Profile → API Tokens → Create Token → Custom), permission **Account → D1 → Edit**. Token R2 ở trên là access key S3, không dùng được cho D1.

Lifecycle rule cho log, phải scope đúng prefix (xem cảnh báo ở mục Lưu ý):

```bash
# cú pháp: lifecycle add <bucket> [name] [prefix] — name và prefix là positional, không phải flag
npx wrangler r2 bucket lifecycle add halagames-device expire-logs logs/ --expire-days 14
npx wrangler r2 bucket lifecycle list halagames-device   # xác nhận prefix đúng là logs/
```

Set env trên Vercel:

```bash
npm install
npx vercel login
npx vercel link

for v in ADMIN_PASSWORD R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET \
         CLOUDFLARE_API_TOKEN D1_DATABASE_ID LOG_INGEST_KEY; do
  npx vercel env add $v production
done

npx vercel deploy --prod
npx vercel schedules invoke device-refresh   # chạy thử ngay
npx vercel schedules executions list device-refresh --since 1d
```

Local: `cp .env.example .env.local`, điền giá trị, rồi `npx vercel dev`. Bắn schedule thủ công ở terminal khác: `npx vercel schedules invoke device-refresh --local`.

## Lưu ý

- **Lifecycle rule phải scope vào prefix `logs/`.** Rule áp cho cả bucket sẽ xoá luôn `keywords.json` sau 14 ngày, và `getKeywords()` âm thầm rơi về `DEFAULT_KEYWORDS` — mất sạch keyword đã chỉnh tay, không có cảnh báo. `devices.json` thì 12 tiếng sau tự sinh lại.
- `LOG_INGEST_KEY` nằm trong game client nên coi như đã lộ. Nó chỉ cho phép ghi, không đọc được log của ai. Chặn thiệt hại bằng cap 32 KiB + lifecycle 14 ngày; muốn chặt hơn thì thêm rate limit hoặc đổi sang token ngắn hạn.
- **Trần ingest trên D1 Free: 100.000 row ghi/ngày** (5 triệu row đọc/ngày, 5 GB storage, database tối đa 500 MB — [pricing](https://developers.cloudflare.com/d1/platform/pricing/), [limits](https://developers.cloudflare.com/d1/platform/limits/)). Một log là một `INSERT` = 1 row ghi, nên ~100k log/ngày là trần cứng. `DELETE` lúc dọn cũng tính là row ghi.
- Ingest đi qua Cloudflare REST API nên còn chịu rate limit chung của API đó ([docs](https://developers.cloudflare.com/fundamentals/api/reference/limits/) — chưa đo thực tế). Nếu burst cao thì chuyển riêng phần ingest sang một Cloudflare Worker binding D1 + R2 trực tiếp: bỏ được cả REST lẫn invocation Vercel.
- `public/` là output directory của Vercel. Không có nó thì Vercel publish cả repo thành static và `lib/*.ts`, `schema.sql` đọc được qua URL.
- **Chưa deploy, chưa tạo D1.** Bucket `halagames-device` và 5 env của phần device đã set trên production. Còn thiếu đúng 3 env: `CLOUDFLARE_API_TOKEN`, `D1_DATABASE_ID`, `LOG_INGEST_KEY`. Tên database `halagames-logs` là tôi tự đặt.
- Schedule trên Vercel **Hobby luôn có jitter 15 phút**, nên giờ chạy lệch tới 15 phút so với 08:00/20:00. Pro mặc định jitter 1 phút.
- Schedule mới **active ở production, inactive ở Preview**. Đổi tên schedule = xoá cái cũ và tạo mới (mất history), nên giữ nguyên tên `device-refresh`.
- `function: "api/refresh"` là **build output path**, không phải tên file nguồn. Đổi chỗ file thì phải sửa `vercel.json`.
- Keyword khớp 0 model hiện tại: `Galaxy S11`, `Galaxy S12`, `Galaxy S27`, `Xiaomi 16`, `Xiaomi 16 Ultra`, `Xiaomi 18 Ultra`, `Find X11`, `Find N4`. Máy chưa ra (hoặc không tồn tại — Xiaomi nhảy 15 → 17, không có số 16). Tự khớp khi Google thêm.
- `Pixel` khớp luôn `Pixel Watch`, `Pixel Tablet`, `Pixel Slate` (không phải điện thoại). Muốn chặn thì thay bằng từng `Pixel 9`, `Pixel 10`…
- List gốc có `Galaxy Fold` nhưng **không** có `Galaxy Z Fold` — Z Fold2…Z Fold8 (74 model) hiện không vào list nào. Thêm `Galaxy Z Fold*` qua trang admin nếu muốn.
- Kiểm tra phía client đang so sánh với cái gì. Output là cột `Model` của Google (vd `SM-S901E`); nếu client đọc một chuỗi có kèm hãng (`samsung SM-S901E`) thì so sánh bằng `Contains`, không `==`.
- `/devices.json` đi qua Vercel Function. Nếu client gọi nhiều và muốn bỏ hẳn function khỏi đường đọc, bật public domain cho bucket R2 rồi trỏ client vào URL đó.
- `_cloudflare/` là bản Worker cũ (`index.ts`, `ui.ts`, `wrangler.jsonc`), để lại tham khảo, không build.

## Test

```bash
npm test
npm run typecheck
```

139 test, 6 file trong `tests/`: `lib/match.test.ts` (decode UTF-16/UTF-8, parse CSV có quote/newline, rule khớp keyword, guard header + số dòng, normalize) và `api/admin.test.ts` (auth sai/thiếu/malformed → 401, form content-type → 415, list/action/keyword sai → 400, add đầu tiên trên store rỗng dựng đúng `devices.json`, source lỗi 503 hoặc header đổi thì `devices.json` giữ nguyên và `lastRun.ok=false`, state + preview). `tests/logs.test.ts` (ingest auth, R2 key layout, mọi case input xấu kể cả `gameId` dạng `../../etc`, escape LIKE, clamp limit/page, whitelist sort, dọn theo xác suất, detail 404 khi R2 đã xoá) và `tests/ui.test.ts` (biên dịch đoạn `<script>` trong `ADMIN_HTML` bằng `new Function` — backtick lạc trong template literal sẽ làm chết cả trang mà tsc không thấy).

`tests/d1.test.ts` kiểm client D1: đúng URL endpoint, mọi param gửi dạng string (REST API khai báo `params` là array of string), và bốn đường lỗi — HTTP lỗi, `success:false`, statement fail, body không phải JSON.

Test mock `lib/store.ts` và `lib/d1.ts` bằng Map nên chạy không cần credential. Test nằm ngoài `api/` vì Vercel build mọi file trong `api/` thành function; `vitest.config.ts` loại `.vercel/**` vì `vercel build` nhân bản repo vào đó.

Đã chạy pipeline device thật trên CSV live (fetch + parse + match): 54746 dòng → flagship 305, expensive 1413, bad 15.

`vercel build` chạy sạch: ra đúng 4 function (`admin`, `devices`, `logs`, `refresh`), không có file test nào thành function, import đuôi `.js` hoạt động, rewrite `/api/logs/:id` có trong `.vercel/output/config.json`.

SQL trong `schema.sql` đã chạy thật trên `node:sqlite`: bind dạng string vẫn vào cột INTEGER đúng (column affinity), `LIMIT '2' OFFSET '2'` chạy, escape LIKE chặn `lv_1` ăn lan sang `lvX1`, prune xoá đúng row quá 14 ngày.

**Chưa test**: ghi lên R2 thật (`lib/store.ts`), D1 thật qua REST (`lib/d1.ts`), `vercel dev` — đều cần credential. Hai chỗ rủi ro khi deploy lần đầu: (1) import tương đối dùng đuôi `.js` cho file `.ts` — đúng cả khi Vercel bundle lẫn khi chạy ESM thuần, nhưng chưa chạy qua `vercel build`; (2) `@aws-sdk/client-s3` với R2 đã set `requestChecksumCalculation: 'WHEN_REQUIRED'` để tránh CRC32 header, chưa đối chiếu với R2 thật.
