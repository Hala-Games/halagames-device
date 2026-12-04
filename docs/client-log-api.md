# Gửi log từ game client

Base URL: `https://halagames-device.vercel.app`
Key: `LOG_INGEST_KEY` (Hala cấp riêng, gửi ở header `x-api-key`)

Log giữ **14 ngày** rồi tự xoá.

---

## 1. Gửi log

```
POST /api/logs
x-api-key: <LOG_INGEST_KEY>
content-type: application/json

{
  "content": "boom\nstack trace...",
  "gameId": "tlmn",
  "levelId": "lv_12",
  "type": "crash",
  "draft": 1
}
```

| field | kiểu | bắt buộc | giới hạn |
|---|---|---|---|
| `content` | string | có | không rỗng, ≤ 32768 byte UTF-8 (~32 KiB) |
| `gameId` | string | có | chỉ `A-Z a-z 0-9 . _ -`, ≤ 64 ký tự |
| `levelId` | string | có | chỉ `A-Z a-z 0-9 . _ -`, ≤ 64 ký tự |
| `type` | string | có | chỉ `A-Z a-z 0-9 . _ -`, ≤ 64 ký tự |
| `draft` | `1` / `true` / `0` / `false` | không | thiếu thì coi như `0` |

`gameId`/`levelId`/`type` **không nhận** khoảng trắng, `/`, tiếng Việt có dấu, ký tự lạ. Sai một field là cả
request bị từ chối, không log nào được ghi. Chuỗi `"1"` cho `draft` cũng bị từ chối — gửi số `1` hoặc `true`.

`type` là chuỗi tự do, không phải enum. Bên bạn tự quy ước: `crash`, `net_error`, `desync`, `replay`…

Thành công `201`:

```json
{
  "id": "0f8a...-...-...",
  "gameId": "tlmn",
  "levelId": "lv_12",
  "type": "crash",
  "createdAt": 1764745200000,
  "r2Key": "logs/tlmn/2026-12-03/0f8a....txt",
  "state": "pending",
  "confirmMsLeft": 300000
}
```

Lỗi: `400 {"error":"..."}` (sai input — retry bao nhiêu lần cũng sai), `401` (sai/thiếu key).

---

## 2. `draft` — ghi tạm, 5 phút sau tự thành chính thức

Gửi `draft: 1` khi **chưa biết bản ghi có đáng giữ hay không**.

- Trong **5 phút**, bạn gọi confirm để **xoá** nó hoặc **chốt** nó lại.
- Hết 5 phút không gọi gì → nó **tự thành chính thức**. Mặc định là **giữ**, không phải mất.

Mặc định giữ là có chủ ý: game crash thì confirm không bao giờ tới, mà đó lại đúng là lúc bản ghi đáng
đọc nhất. Nên **không cần** sợ mất log khi client chết.

Muốn confirm thì phải **đợi response `201` để lấy `id`**. Log thường (`draft` không gửi) thì vẫn
fire-and-forget được như cũ.

---

## 3. Confirm

```
POST /api/logs/<id>/confirm
x-api-key: <LOG_INGEST_KEY>
content-type: application/json

{"action": "keep"}      → chốt lại, giữ luôn
{"action": "delete"}    → xoá, log biến mất
```

Thành công `200 {"id":"<id>","action":"keep"}`.

| mã | `error` | nghĩa |
|---|---|---|
| `400` | `action must be 'keep' or 'delete'` | thiếu `action` hoặc sai giá trị |
| `401` | `unauthorized` | sai/thiếu `x-api-key` |
| `404` | `not found` | không có log id đó, hoặc id sai format UUID |
| `409` | `not a draft` | log đó gửi không phải dạng draft |
| `409` | `already confirmed` | đã `keep` rồi |
| `409` | `confirm window closed` | quá 5 phút, log đã thành chính thức |

Gọi `keep` hai lần hoặc confirm muộn đều **không phá gì** — chỉ trả `409`. An toàn để retry.

`confirmMsLeft` trong response `201` là **giới hạn trên**, không phải thời gian thực còn lại: server ở US,
DB ở châu Á, nên lúc bạn đọc được số đó thì đã trôi một round trip. Đừng canh sát mốc 5 phút.

---

## 4. Unity

```csharp
using System.Collections;
using System.Text;
using UnityEngine;
using UnityEngine.Networking;

public static class HalaLog
{
    const string BASE = "https://halagames-device.vercel.app";
    const string KEY  = "<LOG_INGEST_KEY>";

    [System.Serializable]
    class Body { public string content, gameId, levelId, type; public int draft; }

    [System.Serializable]
    class Created { public string id; public string state; }

    static UnityWebRequest Post(string url, string json)
    {
        var req = new UnityWebRequest(url, "POST")
        {
            uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(json)),
            downloadHandler = new DownloadHandlerBuffer(),
            timeout = 10,
        };
        req.SetRequestHeader("content-type", "application/json");
        req.SetRequestHeader("x-api-key", KEY);
        return req;
    }

    /// Log thường: gửi rồi quên.
    public static void Send(string content, string gameId, string levelId, string type)
    {
        var body = new Body { content = content, gameId = gameId, levelId = levelId, type = type, draft = 0 };
        var req = Post(BASE + "/api/logs", JsonUtility.ToJson(body));
        var op = req.SendWebRequest();
        op.completed += _ => req.Dispose();
    }

    /// Draft: trả id qua callback để confirm sau. id = null nếu gửi thất bại.
    public static IEnumerator SendDraft(
        string content, string gameId, string levelId, string type, System.Action<string> onId)
    {
        var body = new Body { content = content, gameId = gameId, levelId = levelId, type = type, draft = 1 };
        using (var req = Post(BASE + "/api/logs", JsonUtility.ToJson(body)))
        {
            yield return req.SendWebRequest();
            if (req.result != UnityWebRequest.Result.Success)
            {
                Debug.LogWarning($"log failed {req.responseCode} {req.downloadHandler.text}");
                onId(null);
                yield break;
            }
            onId(JsonUtility.FromJson<Created>(req.downloadHandler.text).id);
        }
    }

    /// action = "keep" hoac "delete". Khong goi trong 5 phut thi log tu thanh chinh thuc.
    public static IEnumerator Confirm(string id, string action)
    {
        if (string.IsNullOrEmpty(id)) yield break;
        using (var req = Post($"{BASE}/api/logs/{id}/confirm", "{\"action\":\"" + action + "\"}"))
        {
            yield return req.SendWebRequest();
            if (req.result != UnityWebRequest.Result.Success)
                Debug.LogWarning($"confirm {action} failed {req.responseCode} {req.downloadHandler.text}");
        }
    }
}
```

Dùng:

```csharp
string logId = null;

// Bắt đầu màn: ghi tạm.
yield return HalaLog.SendDraft(replayJson, "tlmn", "lv_12", "replay", id => logId = id);

// Kết màn, trong vòng 5 phút:
if (playerCrashedOrSomethingInteresting)
    yield return HalaLog.Confirm(logId, "keep");
else
    yield return HalaLog.Confirm(logId, "delete");

// Nếu game chết trước khi tới đây: log vẫn được giữ. Đúng như mong đợi.
```

---

## 5. Lưu ý

- `LOG_INGEST_KEY` nằm trong build client nên coi như **đã lộ**. Nó chỉ cho phép **ghi** và **confirm
  draft trong 5 phút**, không đọc được log của ai. Đừng dùng lại key này cho việc gì khác.
- Mỗi log là một row database, trần free tier là **100.000 row ghi/ngày**. Mỗi draft được confirm tốn
  **2 row** (ghi + confirm). Đừng log mỗi frame — chỉ log sự kiện đáng điều tra.
- Gọi log **không được chặn gameplay**. `timeout = 10` giây, thất bại thì bỏ qua.
- Xem log ở `https://halagames-device.vercel.app` tab **Logs** (cần `ADMIN_PASSWORD`, user để trống).
  Trong đó cột trạng thái phân biệt: `✓ client xác nhận giữ`, `⚠ client không trả lời` (client chết),
  `⏳ draft (còn Np)`.
