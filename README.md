# halagames-device

Vercel Function: lấy danh sách Android device từ Google, phân loại theo keyword marketing name, ghi JSON lên **Cloudflare R2**.

Compute chạy trên Vercel (không bị cap 10ms CPU như Cloudflare Workers Free), output vẫn nằm trên R2 qua S3 API.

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

Keyword lưu trên R2 ở `keywords.json`; R2 strongly consistent nên ghi xong đọc lại ra ngay. R2 chưa có `keywords.json` → dùng `DEFAULT_KEYWORDS`. Xoá hết keyword của một list thì list đó rỗng, defaults không sống lại.

`POST /api/admin` đọc-sửa-ghi cả list, nên hai người sửa cùng lúc có thể mất một thay đổi. Một admin thì không sao.

Auth = HTTP Basic, chỉ check password (user bỏ qua) bằng `crypto.timingSafeEqual`. POST bắt buộc `content-type: application/json` để browser không replay credential từ site khác.

## Setup

R2 (Cloudflare dashboard → R2):

```bash
# bucket
npx wrangler r2 bucket create halagames-device
```

Tạo R2 API token (dashboard → R2 → Manage API Tokens, quyền Object Read & Write cho bucket này), rồi set env trên Vercel:

```bash
npm install
npx vercel login
npx vercel link

for v in ADMIN_PASSWORD R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
  npx vercel env add $v production
done

npx vercel deploy --prod
npx vercel schedules invoke device-refresh   # chạy thử ngay
npx vercel schedules executions list device-refresh --since 1d
```

Local: `cp .env.example .env.local`, điền giá trị, rồi `npx vercel dev`. Bắn schedule thủ công ở terminal khác: `npx vercel schedules invoke device-refresh --local`.

## Lưu ý

- **Chưa deploy, chưa tạo bucket, chưa set env.** Tên bucket `halagames-device` là tôi tự đặt.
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
npm test        # vitest 13 test: decode, parse CSV, rule khớp keyword, guard, normalize
npm run typecheck
```

27 test: `lib/match.test.ts` (decode UTF-16/UTF-8, parse CSV có quote/newline, rule khớp keyword, guard header + số dòng, normalize) và `api/admin.test.ts` (auth sai/thiếu/malformed → 401, form content-type → 415, list/action/keyword sai → 400, add đầu tiên trên store rỗng dựng đúng `devices.json`, source lỗi 503 hoặc header đổi thì `devices.json` giữ nguyên và `lastRun.ok=false`, state + preview). `api/admin.test.ts` mock `lib/store.ts` bằng Map nên chạy không cần credential.

Đã chạy pipeline thật trên CSV live (fetch + parse + match): 54746 dòng → flagship 305, expensive 1413, bad 15.

**Chưa test**: ghi lên R2 thật (`lib/store.ts`), `vercel dev`, `vercel build` — đều cần credential/login. Hai chỗ rủi ro khi deploy lần đầu: (1) import tương đối dùng đuôi `.js` cho file `.ts` — đúng cả khi Vercel bundle lẫn khi chạy ESM thuần, nhưng chưa chạy qua `vercel build`; (2) `@aws-sdk/client-s3` với R2 đã set `requestChecksumCalculation: 'WHEN_REQUIRED'` để tránh CRC32 header, chưa đối chiếu với R2 thật.
