# Phòng chờ ảo (Virtual Waiting Room): tổng quan

> **Tóm gọn:** Load balancer chỉ **chia đều request** cho các pod. Việc **ai được mua trước** do phòng chờ quyết định:
> - Người dùng xếp hàng trong Redis.
> - Mỗi lần người dùng hỏi trạng thái, một đoạn Lua kiểm tra 3 điều kiện.
> - Qua cả 3 thì người đó nhận **vé thông hành JWT** hạn 10 phút để đặt vé.

---

## 1. Load balancer chia request thế nào

```mermaid
flowchart LR
    U[Trình duyệt] --> ALB["AWS ALB<br/>round robin"]
    ALB --> G1[gateway · AZ a]
    ALB --> G2[gateway · AZ b]
    ALB --> G3[gateway · AZ c]
    G1 & G2 & G3 --> S["K8s Service<br/>chọn ngẫu nhiên"]
    S --> W1[waiting-room pod 1]
    S --> W2[waiting-room pod 2]
    W1 & W2 --> R[("Redis<br/>dữ liệu dùng chung")]
```

| Tầng | Cách chọn pod nhận request | Ghi chú |
|---|---|---|
| ALB → gateway | **Round robin** (mặc định của ALB) | `target-type: ip` gửi thẳng vào IP pod. Pod chỉ nhận request khi `/health/ready` trả 200. |
| gateway → waiting-room | **Ngẫu nhiên** qua kube-proxy | Không dùng sticky session. |
| Tự co giãn | **HPA** | Gateway 2–12 pod, booking 3–40 pod. |

**Vì sao không cần sticky session?** Một người có thể join ở pod AZ a, hỏi trạng thái ở pod AZ b và đặt vé qua gateway AZ c mà vẫn chạy đúng, vì:
- trạng thái nằm hết trong Redis dùng chung;
- mọi pod giữ cùng một khoá ký token.

### 1.1. Một request đi qua những lớp nào

Mỗi request đi qua 5 lớp. Lớp nào từ chối thì request dừng ở đó, không đi tiếp.

```mermaid
flowchart TD
    A[Request từ Internet] --> L1
    subgraph L1["Lớp 1 · AWS ALB"]
      direction LR
      a1["HTTP → 301 sang HTTPS"] --> a2["Chọn pod gateway khoẻ<br/>(round robin)"]
    end
    L1 --> L2
    subgraph L2["Lớp 2 · API Gateway (định tuyến)"]
      direction LR
      b1["Gắn correlation-id, đo metrics"] --> b2["Khớp tiền tố URL<br/>→ chọn service"] --> b3["Riêng POST /api/bookings:<br/>kiểm tra vé phòng chờ"]
    end
    L2 --> L3
    subgraph L3["Lớp 3 · Gọi xuống service (resilience)"]
      direction LR
      c1["Circuit breaker<br/>đang mở? → 503"] --> c2["Timeout 10 giây"] --> c3["Retry 1 lần sau 150ms<br/>(chỉ khi lỗi mạng)"]
    end
    L3 --> L4
    subgraph L4["Lớp 4 · Kubernetes"]
      direction LR
      d1["NetworkPolicy:<br/>ai được gọi ai"] --> d2["Service chọn ngẫu nhiên<br/>một pod Ready"]
    end
    L4 --> L5
    subgraph L5["Lớp 5 · Trong service"]
      direction LR
      e1["Xác thực JWT"] --> e2["Rate limit<br/>theo user hoặc IP"] --> e3["Validate input"] --> e4["Xử lý nghiệp vụ"]
    end
```

### 1.2. Bảng định tuyến của gateway

Gateway khớp **tiền tố URL** theo thứ tự trong `SERVICE_ROUTES`. Không khớp tiền tố nào thì trả **404** `No gateway route matched`.

| Tiền tố URL | Chuyển tới | Cổng | Chặn thêm ở gateway |
|---|---|---|---|
| `/api/waiting-room` | waiting-room-service | 5106 | — |
| `/api/auth`, `/api/users`, `/api/admin` | auth-service | 5101 | — |
| `/api/companies`, `/api/events`, `/api/tickets`, `/api/upload` | catalog-service | 5102 | — |
| `/api/bookings`, `/api/payment` | booking-service | 5103 | `POST /api/bookings` bắt buộc có vé phòng chờ |
| `/api/checkin` | checkin-service | 5104 | — |
| `/api/notifications` | notification-service | 5105 | `/internal/*` không mở ra ngoài |

Khi chuyển tiếp, gateway:
- **bỏ các header hop-by-hop** (`connection`, `host`, `content-length`, `transfer-encoding`…) và các header `access-control-*`;
- **thêm** `x-gateway-service`, `x-correlation-id` và `x-internal-api-key`, để service biết request đến từ gateway;
- **xin bản không nén** từ service (`accept-encoding: identity`), vì gateway sẽ tự nén khi trả về client;
- **giới hạn body** 10 MB.

### 1.3. Chính sách khi service phía sau chậm hoặc lỗi

| Chính sách | Giá trị ở gateway | Áp dụng khi nào |
|---|---|---|
| Timeout | **10 giây** (`GATEWAY_UPSTREAM_TIMEOUT_MS`) | Service không trả lời sau 10 giây thì coi là lỗi. |
| Retry | **1 lần**, chờ **150 ms** | Chỉ khi **lỗi mạng**: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, timeout. |
| Circuit breaker | Mở sau **5 lỗi liên tiếp**, nghỉ **15 giây** | Đang mở thì trả 503 ngay, không gọi xuống. Hết 15 giây thì thử 1 request (half-open): thành công thì đóng lại. |
| Lỗi cuối cùng | **502** `Upstream service unavailable` | Hết retry vẫn lỗi. |

Lưu ý:
- Gateway nhận mọi mã HTTP từ service (`validateStatus: () => true`). Vì vậy service **trả về 500/503 thì gateway chuyển nguyên cho client**: không retry và không tính là lỗi cho circuit breaker. Chỉ lỗi mạng hoặc timeout mới làm circuit breaker mở.
- Circuit breaker lưu trong **bộ nhớ của từng pod gateway**, không chia sẻ giữa các pod. Có 5 pod gateway thì mỗi pod tự đếm lỗi riêng.

### 1.4. Chính sách mạng (ai được gọi ai)

Namespace `ticketstage` **chặn hết mặc định** (`default-deny` cả chiều vào lẫn chiều ra). Chỉ những đường dưới đây được mở:

| Service | Ai được gọi vào |
|---|---|
| api-gateway (5000) | ALB từ Internet |
| waiting-room (5106) | chỉ api-gateway |
| auth (5101) | api-gateway |
| catalog (5102) | api-gateway, auth, booking |
| booking (5103) | api-gateway, auth |
| checkin (5104) | api-gateway, auth |
| notification (5105) | api-gateway |

Ngoài ra, mọi pod được phép gọi DNS (53) và gửi telemetry (4318). Prometheus được phép đọc metrics ở tất cả các cổng.

### 1.5. Chính sách giới hạn tần suất (rate limit) trong service

Bộ đếm theo **cửa sổ cố định**. Nơi lưu bộ đếm do `RATE_LIMIT_STORE` quyết định: Redis, MongoDB hoặc bộ nhớ. Bộ đếm dùng chung nên áp dụng đúng trên mọi pod.

| Giới hạn | Mặc định | Đếm theo |
|---|---|---|
| Đăng nhập | 10 lần / 15 phút | IP |
| Quên mật khẩu | 5 lần / 1 giờ | IP |
| Làm mới token | 30 lần / 1 phút | IP |
| **Tạo booking** | **8 lần / 1 phút** | User (không có thì IP) |
| Thanh toán | 12 lần / 1 phút | User (không có thì IP) |

Vượt giới hạn thì trả **429**.

### 1.6. Chính sách co giãn và sẵn sàng

**Tự co giãn (HPA).** Kubernetes thêm pod khi CPU hoặc RAM trung bình vượt ngưỡng.

| Service | Số pod | Ngưỡng CPU | Ngưỡng RAM | Ghi chú |
|---|---|---|---|---|
| api-gateway | 2 – 20 | 65% | 75% | |
| waiting-room | 2 – 12 | 60% | — | Chỉ giảm pod sau 5 phút tải thấp |
| auth | 2 – 12 | 65% | — | |
| catalog | 2 – 20 | 65% | — | |
| **booking** | **3 – 40** | **60%** | **75%** | Tăng nhanh: sau 30 giây ổn định, mỗi phút **gấp đôi hoặc thêm 5 pod** (lấy số lớn hơn). Chỉ giảm pod sau 5 phút. |
| checkin | 2 – 12 | 65% | — | |
| notification | 2 – 12 | 65% | 75% | |

**Giữ dịch vụ sống khi bảo trì node (PDB).** Booking luôn còn ít nhất **2 pod**, các service khác ít nhất **1 pod**.

**Rải pod.** `topologySpreadConstraints` rải pod đều lên các node (`maxSkew: 1`), không dồn hết vào một máy.

**Kiểm tra sức khoẻ pod.**

| Probe | Đường dẫn | Tác dụng |
|---|---|---|
| startup | `/health/live` | Cho pod tối đa 2 phút để khởi động. |
| readiness | `/health/ready` (mỗi 10 giây) | Chưa Ready thì **không nhận traffic** từ ALB và Service. |
| liveness | `/health/live` | Treo thì Kubernetes khởi động lại pod. |

### 1.7. Rủi ro cần lưu ý

- ⚠️ **Retry có thể làm đặt vé trùng.** Gateway retry cả `POST`. Giả sử `POST /api/bookings` đã chạy xong ở booking-service nhưng phản hồi về gateway quá 10 giây. Gateway sẽ gửi lại và có thể tạo booking thứ hai, vì API tạo booking chưa có idempotency key. Cách xử lý: chỉ retry `GET`/`HEAD`, hoặc thêm header `Idempotency-Key` cho request tạo booking.
- ⚠️ **Circuit breaker không thấy lỗi 5xx.** Service trả về 500/503 liên tục thì circuit breaker vẫn đóng, gateway vẫn tiếp tục dồn request vào service đó.

---

## 2. Hành trình của một người mua

```mermaid
sequenceDiagram
    participant B as Trình duyệt
    participant G as API Gateway
    participant W as Waiting-room
    participant R as Redis

    Note over B,R: ① Vào hàng
    B->>W: POST /join {eventIds}
    W->>R: ZADD queue (score = thời điểm join)
    W-->>B: 202 · entryToken

    Note over B,R: ② Hỏi trạng thái mỗi 5 giây
    B->>W: GET /status
    W->>R: EVAL Lua (kiểm tra 3 điều kiện)
    R-->>W: chưa đủ điều kiện
    W-->>B: waiting · vị trí 37 · ước tính chờ 60 giây

    Note over B,R: ③ Đến lượt
    B->>W: GET /status
    W->>R: EVAL Lua → admitted
    W->>W: Ký JWT (hạn 600 giây)
    W-->>B: admitted · accessToken

    Note over B,R: ④ Đặt vé
    B->>G: POST /api/bookings + x-waiting-room-token + Bearer
    alt Token hợp lệ và đúng chủ
        G->>G: Gắn header entry-id, event-ids
        G-->>B: chuyển sang booking-service
    else Thiếu, sai hoặc hết hạn
        G-->>B: 428 / 403
    end
```

---

## 3. Đưa người vào hàng (join)

1. **Nhóm theo giỏ vé.** Từ 1–10 event trong giỏ, service tạo một `campaignId`. Mỗi `campaignId` có một hàng riêng.
2. **Chống chen hàng hai lần.** Service băm `userId + fingerprint` (SHA-256). Nếu người này đang chờ hoặc đã được vào thì trả lại chỗ cũ, không tạo chỗ mới.
3. **Lấy số thứ tự.** Service tạo `entryId` ngẫu nhiên và thêm vào Sorted Set với:
   ```
   score = thời điểm join (ms) × 1000 + ngẫu nhiên(0–999)
   ```
4. **Chống trùng khi gửi đồng thời.** Khoá danh tính được ghi bằng `SET NX`, nên chỉ một bản ghi thắng. Bản còn lại bị xoá ngay.

→ Kết quả là một hàng **gần như FIFO** theo thời gian join. Hai người join trong cùng một mili giây thì số ngẫu nhiên quyết định ai trước.

---

## 4. Thuật toán cho người vào mua

Không có tiến trình chạy nền nào chủ động gọi người. **Mỗi lần trình duyệt hỏi trạng thái**, Redis chạy một đoạn Lua **nguyên khối**: không request nào chen vào giữa được, nên hai pod không thể cùng cho quá số người.

### Hàng đợi trông như thế nào

```
 Đầu hàng                                                Cuối hàng
 ┌────┐ ┌────┐ ┌────┐ ┌────┐       ┌────┐
 │ #1 │ │ #2 │ │ #3 │ │ #4 │  ...  │#37 │ ...
 └────┘ └────┘ └────┘ └────┘       └────┘
 └─ được xét ─┘ └──── chờ ─────────── (bạn)
        │
        ▼
 ┌──────────────────────────────────────┐
 │ CỬA VÀO: còn suất? chưa vượt tốc độ? │
 └──────────────────────────────────────┘
```

### Lưu đồ xử lý mỗi lần hỏi trạng thái

```mermaid
flowchart TD
    A[GET /status] --> C1["Dọn dẹp:<br/>• bỏ người hết 10 phút khỏi active<br/>• bỏ lượt cũ hơn 60 giây khỏi recent"]
    C1 --> D{"Đã admitted<br/>và còn hạn?"}
    D -- Có --> OK
    D -- Không --> G1{"Cổng 1<br/>active < 200?"}
    G1 -- Không --> WAIT
    G1 -- Có --> G2{"Cổng 2<br/>recent 60 giây < 120?"}
    G2 -- Không --> WAIT
    G2 -- Có --> G3{"Cổng 3<br/>vị trí trong top 2?"}
    G3 -- Không --> WAIT
    G3 -- Có --> OK["✅ ADMITTED<br/>rời queue → vào active (hết hạn now+600s)<br/>ghi vào recent · ký JWT"]
    WAIT["⏳ WAITING<br/>trả vị trí + thời gian chờ ước tính<br/>hỏi lại sau 5 giây"]
```

### Ba cổng (giá trị mặc định)

| Cổng | Điều kiện | Mặc định | Ý nghĩa |
|---|---|---|---|
| 1. Sức chứa | `active < CAPACITY` | **200** | Số người được mua cùng lúc. Giống một semaphore 200 suất, mỗi suất tự trả lại sau 10 phút. |
| 2. Tốc độ | `recent < ADMISSION_RATE` | **120 / phút** | Cửa sổ trượt 60 giây, chặn việc xả quá nhiều người trong một lúc. |
| 3. Đầu hàng | `rank < ceil(120 / 60)` | **Top 2** | Chỉ người đứng đầu hàng mới được xét, để giữ thứ tự FIFO. |

**Thời gian chờ ước tính** = `ceil(vị trí / 120) × 60` giây, tối thiểu 5 giây.

> **Bản chất thuật toán:** hàng đợi FIFO + giới hạn số người mua cùng lúc + giới hạn tốc độ theo cửa sổ trượt.

---

## 5. Vé thông hành (JWT) và chốt chặn ở gateway

| Thuộc tính | Giá trị |
|---|---|
| Thuật toán ký | HS256, khoá `WAITING_ROOM_TOKEN_SECRET` (nếu thiếu thì dùng `JWT_SECRET`) |
| Thời hạn | 600 giây |
| Nội dung | `entryId`, `eventIds`, `userId`, `fingerprintHash`, `jti` |
| Cách gửi | Chỉ nằm trong response trạng thái, có `Cache-Control: no-store` |

Khi đặt vé (`POST /api/bookings`), gateway (`requireWaitingRoomAccess`) xử lý như sau:

| Tình huống | Kết quả |
|---|---|
| Thiếu token phòng chờ hoặc token đăng nhập | ❌ **428** `WAITING_ROOM_REQUIRED` |
| Token sai hoặc hết hạn, hoặc `userId` trong token không khớp người đăng nhập | ❌ **403**, phải xếp hàng lại |
| Hợp lệ | ✅ Gắn `x-waiting-room-entry-id` và `x-waiting-room-event-ids` vào header rồi chuyển sang booking-service |

Gateway chỉ chặn khi `WAITING_ROOM_ENABLED=true`.

---

## 6. Dữ liệu trong Redis

| Key | Kiểu | Nội dung |
|---|---|---|
| `waiting-room:queue:{campaign}` | Sorted Set | Hàng đợi. Score = thời điểm join. |
| `waiting-room:active:{campaign}` | Sorted Set | Người đang được mua. Score = thời điểm hết hạn. |
| `waiting-room:recent:{campaign}` | Sorted Set | Các lượt cho vào trong 60 giây gần nhất, dùng để giới hạn tốc độ. |
| `waiting-room:entry:{id}` | Hash | Trạng thái `waiting`, `admitted` hoặc `expired`, cùng eventIds và userId. TTL 1 giờ. |
| `waiting-room:identity:{campaign}:{hash}` | String | Khoá chống vào hàng hai lần cho cùng một người. |

### Tham số cấu hình

| Biến môi trường | Mặc định | Ý nghĩa |
|---|---|---|
| `WAITING_ROOM_ACTIVE_CAPACITY` | 200 | Số người mua cùng lúc |
| `WAITING_ROOM_ADMISSION_RATE_PER_MINUTE` | 120 | Số người được cho vào mỗi phút |
| `WAITING_ROOM_ACCESS_TTL_SECONDS` | 600 | Thời gian được mua sau khi vào |
| `WAITING_ROOM_ENTRY_TTL_SECONDS` | 3600 | Thời gian giữ chỗ trong hàng |

---

## 7. Hạn chế hiện tại

- ⚠️ **Cho vào chỉ khi người dùng hỏi trạng thái.** Không có tiến trình chạy nền. Trong top 2, ai hỏi trước thì vào trước, nên tốc độ cho vào không đều chính xác 2 người mỗi giây.
- ⚠️ **Hạn mức tính theo tổ hợp event, không theo từng event.** Giỏ `[A]` và giỏ `[A,B]` là hai hàng khác nhau, nên tổng số người mua concert A có thể vượt 200.
- ⚠️ **Dùng một khoá bí mật chung (HMAC).** Pod nào có khoá để kiểm tra thì cũng tự ký được token. Chưa có cơ chế xoay khoá theo `kid` hoặc JWKS.
- ⚠️ **Thời gian chờ chỉ là ước lượng.** Công thức chưa tính tới những suất được trả lại khi người khác hết 10 phút.

---

## 8. Vì sao chọn và xây như vậy

Mỗi quyết định dưới đây đi theo cùng một khung: **vấn đề → các lựa chọn → chọn gì → vì sao → phải trả giá gì**.

### 8.1. Bài toán gốc: vì sao cần phòng chờ, không chỉ tăng thêm pod?

Lúc mở bán vé concert, hàng chục nghìn người bấm "Mua" trong vài giây đầu. Chỉ tăng pod (HPA) thì không giải quyết được, vì 4 lý do:

| Lý do | Giải thích |
|---|---|
| **HPA phản ứng chậm** | HPA đo CPU, chờ ổn định 30 giây, rồi pod mới còn phải khởi động và qua readiness. Tổng cộng mất 1–2 phút. Đợt tăng tải đầu tiên đã đánh sập hệ thống trước khi pod mới kịp lên. |
| **Nút cổ chai không nằm ở số pod** | Đặt vé là ghi vào kho vé: giữ ghế, trừ số lượng. MongoDB và khoá trên cùng một sự kiện không tăng theo số pod. Thêm 40 pod booking chỉ làm 40 pod cùng tranh một tài nguyên. |
| **Công bằng** | Không có hàng thì ai có mạng nhanh hơn, bấm F5 nhiều hơn hoặc dùng bot thì thắng. |
| **Chi phí** | Chuẩn bị đủ hạ tầng cho đỉnh tải chỉ kéo dài 5 phút thì rất lãng phí. |

→ **Ý tưởng cốt lõi:** biến **một đợt tăng tải đột ngột** thành **một dòng chảy đều** mà phần đặt vé chịu được. Phòng chờ là **van điều áp** đặt trước booking-service.

### 8.2. Vì sao tách thành service riêng?

| Lựa chọn | Đánh giá |
|---|---|
| Nhét vào gateway | Gateway phải gánh thêm trạng thái hàng đợi, và mọi request khác bị ảnh hưởng theo. |
| Nhét vào booking-service | Lưu lượng hỏi trạng thái (rất nhiều, rất nhẹ) tranh tài nguyên với phần đặt vé (ít, nặng). Đó chính là thứ cần bảo vệ. |
| ✅ **Service riêng** | Co giãn độc lập (2–12 pod). Lỗi ở phòng chờ không làm sập booking. NetworkPolicy chỉ cho gateway gọi vào. |

Hai loại tải có hình dạng khác nhau thì nên được tách ra để co giãn riêng.

### 8.3. Vì sao lưu hàng đợi bằng Redis Sorted Set?

Hàng đợi cần làm được 4 việc: **thêm người**, **biết vị trí của một người**, **lấy người đầu hàng** và **xoá người hết hạn**. Tất cả phải nhanh và dùng chung cho mọi pod.

| Lựa chọn | Thêm | Biết vị trí | Hết hạn | Dùng chung | Kết luận |
|---|---|---|---|---|---|
| Bộ nhớ trong pod | ✅ | ✅ | ✅ | ❌ | Mỗi pod một hàng riêng, sai hoàn toàn |
| MongoDB | ✅ | ⚠️ phải `count` | ⚠️ | ✅ | Chậm khi vài nghìn request/giây hỏi trạng thái |
| SQS / Kafka | ✅ | ❌ không hỏi được vị trí | ❌ | ✅ | Không hiển thị được "bạn đang ở vị trí 37" |
| ✅ **Redis Sorted Set** | `ZADD` O(log N) | `ZRANK` O(log N) | `ZREMRANGEBYSCORE` | ✅ | Đủ cả 4 việc, chạy trong RAM |

Thêm một điểm cộng: Redis chạy được **Lua nguyên khối** (xem 8.5). Đây là chìa khoá để nhiều pod cho người vào mà không vượt hạn mức.

**Cái giá phải trả:** Redis trở thành thành phần bắt buộc. Redis chết thì phòng chờ dừng, nên Redis phải chạy dạng HA (ElastiCache multi-AZ).

### 8.4. Vì sao score = thời điểm join × 1000 + số ngẫu nhiên?

- **Lấy thời điểm join làm thứ tự** cho ra FIFO đúng như người dùng hiểu: "ai vào trước được mua trước". Score cũng tự mang nghĩa, đọc thẳng ra được lúc người đó join.
- **Nhân 1000 rồi cộng số ngẫu nhiên 0–999** vì hàng nghìn người có thể join trong cùng một mili giây. Không có phần ngẫu nhiên thì Redis xếp những người trùng score theo thứ tự chữ cái của `entryId`. Thứ tự đó vẫn tuỳ ý nhưng không minh bạch. Số ngẫu nhiên làm rõ một điều: trùng mili giây thì là may rủi ngang nhau.
- **Không dùng bộ đếm `INCR`:** cách đó cho thứ tự tuyệt đối nhưng tốn thêm một lệnh và một key, mà lợi ích ở mức mili giây gần như bằng không.
- **Cái giá phải trả:** đồng hồ các pod có thể lệch nhau vài mili giây, dù đã đồng bộ bằng NTP. Với hàng đợi tính bằng phút, mức lệch này không đáng kể.

### 8.5. Vì sao quyết định cho vào bằng một đoạn Lua nguyên khối?

**Vấn đề là race condition kiểu "đọc rồi mới ghi".** Giả sử đang có 199 người được mua:

```
Pod A: đọc active = 199 → còn 1 suất → cho người X vào
Pod B: đọc active = 199 → còn 1 suất → cho người Y vào   (cùng lúc với A)
Kết quả: 201 người, vượt hạn mức
```

| Lựa chọn | Nhược điểm |
|---|---|
| Khoá phân tán (Redlock) | Thêm vòng gọi mạng, phải xử lý khoá hết hạn giữa chừng. Mọi pod xếp hàng chờ khoá. |
| `WATCH` / `MULTI` (optimistic) | Khi tải cao, giao dịch xung đột liên tục và phải retry. Càng đông càng chậm, đúng lúc cần nhanh nhất. |
| ✅ **Lua script** | Redis chạy đơn luồng, nên script chạy trọn vẹn, không lệnh nào chen vào giữa. Chỉ một vòng gọi mạng, không cần khoá, không cần retry. |

Đoạn Lua gói cả **dọn dẹp + kiểm tra 3 cổng + chuyển người từ queue sang active** trong một bước, nên trạng thái không bao giờ ở dạng nửa vời.

### 8.6. Vì sao chỉ cho vào khi người dùng hỏi trạng thái, không có tiến trình chạy nền?

| | Tiến trình nền định kỳ gọi người | ✅ Cho vào khi người dùng hỏi |
|---|---|---|
| Hạ tầng | Cần cron/worker và **bầu leader**, nếu không 2 worker cùng chạy | Không cần thêm gì, mọi pod như nhau |
| Người đã đóng tab | Vẫn được cho vào và **chiếm suất 10 phút vô ích** | Không hỏi nữa thì không bao giờ được cho vào, **suất không bị lãng phí** |
| Điểm lỗi | Worker chết thì hàng đứng im | Còn pod nào sống là hàng còn chạy |
| Độ đều | Đều theo nhịp tick | Không đều tuyệt đối (xem mục 7) |

Lý do quyết định là **dòng thứ hai**. Lúc mở bán, rất nhiều người mở tab rồi bỏ đi. Cách "hỏi mới cho vào" tự lọc ra những người **thật sự còn đang chờ**, nên suất mua chỉ dành cho người còn ở đó.

### 8.7. Vì sao cần đúng 3 cổng?

Mỗi cổng chặn một kiểu hỏng khác nhau. Bỏ một cổng thì kiểu hỏng tương ứng quay lại.

| Cổng | Bỏ đi thì sao | Vai trò |
|---|---|---|
| **1. Sức chứa (200)** | Người vào không giới hạn, booking quá tải | Bảo vệ **số người mua đồng thời**, tức tải lên MongoDB và kho vé |
| **2. Tốc độ (120/phút)** | Lúc mở bán, 200 suất bị lấp **trong 1 giây**. 200 người cùng bấm đặt vé một lúc, booking chưa kịp co giãn | **Làm mượt** lưu lượng, cho HPA thời gian phản ứng (scale-up sau 30 giây) |
| **3. Đầu hàng (top 2)** | Người ở vị trí 5000 hỏi đúng lúc có suất là được vào trước người ở vị trí 1, **mất FIFO** | Giữ **công bằng** |

**Vì sao top 2?** `ceil(120 / 60) = 2` là số người được vào mỗi giây. Chỉ xét đúng số người tương ứng với một giây thì hàng vẫn chảy đủ nhanh và người phía sau vẫn không chen lên được.

**Hai con số 200 và 120 có liên hệ với nhau.** Theo định luật Little, `số người đồng thời = tốc độ vào × thời gian ở lại`. Ở đây là `200 = 2 người/giây × 100 giây`. Nghĩa là nếu một người mua mất trung bình khoảng 100 giây thì hai cổng cân bằng nhau. Người mua chậm hơn thì cổng 1 chặn. Người mua nhanh hơn thì cổng 2 chặn. Đây là giá trị **mặc định để khởi đầu**. Giá trị thật phải chỉnh theo kết quả load test của booking-service, qua biến môi trường mà không cần sửa code.

### 8.8. Vì sao suất mua có hạn 10 phút và tự hết hạn?

Đây là **semaphore có thời hạn (lease)**. Không dùng kiểu "mua xong thì trả suất", vì trình duyệt **không đáng tin để báo lại**: người dùng đóng tab, mất mạng hay hết pin thì suất bị giữ mãi và hàng đứng im. Cho suất tự hết hạn đảm bảo hệ thống **luôn tự hồi phục**, không phụ thuộc client. 10 phút đủ để chọn ghế và thanh toán, mà không giữ chỗ quá lâu.

### 8.9. Vì sao trình duyệt hỏi định kỳ (polling 5 giây), không dùng WebSocket?

| | WebSocket / SSE | ✅ Polling 5 giây |
|---|---|---|
| Qua ALB round robin | Kết nối dài gắn chặt vào một pod, khó cân bằng, pod chết thì rớt kết nối hàng loạt | Mỗi lần hỏi là một request ngắn, pod nào trả lời cũng được |
| Co giãn | Pod giữ hàng chục nghìn kết nối mở, scale-down phải xử lý ngắt kết nối | Pod không giữ gì, thêm hay bớt tuỳ ý |
| Độ trễ | Tức thì | Chậm tối đa 5 giây, chấp nhận được khi phải chờ hàng phút |

Ước tính tải: 100.000 người chờ ÷ 5 giây ≈ 20.000 request/giây. Mỗi request chỉ chạy một đoạn Lua vài lệnh Redis, nên 12 pod và Redis chịu được. Header `Retry-After: 5` cũng cho phép tăng khoảng cách hỏi khi cần giảm tải.

### 8.10. Vì sao dùng vé thông hành JWT, và kiểm tra ở gateway?

- **JWT tự chứng minh được tính hợp lệ.** Gateway kiểm tra bằng chữ ký, **không cần hỏi Redis** cho mỗi request đặt vé. Phần đặt vé vì thế không phụ thuộc vào phòng chờ còn sống hay không.
- **Gắn `userId` + `fingerprintHash`** để người khác không dùng được token: copy token sang tài khoản khác thì nhận 403.
- **Hạn 600 giây khớp với hạn suất mua** ở 8.8. Token và suất cùng hết hạn một lúc.
- **Kiểm tra ở gateway, không ở booking:** request không hợp lệ bị chặn **từ cửa**, không tốn tài nguyên của booking. Booking-service cũng không cần biết phòng chờ tồn tại, và có thể bật hay tắt phòng chờ bằng `WAITING_ROOM_ENABLED`.
- **Dùng HS256 (khoá chung), không dùng RS256:** gateway và waiting-room cùng một vùng tin cậy, nên HS256 đơn giản và nhanh hơn. **Cái giá phải trả:** ai giữ khoá kiểm tra cũng ký được token (đã ghi ở mục 7). Muốn chặt hơn thì chuyển sang RS256 và JWKS.
- **Chỉ chặn `POST /api/bookings`:** xem sự kiện hay xem giá không tranh tài nguyên khan hiếm, nên không bắt xếp hàng. Chỉ thao tác **chiếm vé** mới cần qua cửa.

### 8.11. Vì sao chống vào hàng hai lần bằng `SET NX`?

Không chống thì một người mở 10 tab hoặc chạy bot sẽ có 10 chỗ trong hàng, tức cơ hội gấp 10 lần. Khoá `identity` theo `userId + fingerprint` bảo đảm **mỗi người một chỗ**. `SET NX` là thao tác nguyên khối, nên 10 request đến cùng lúc vẫn chỉ một request thắng.

### 8.12. Vì sao chọn cách cân bằng tải này?

| Quyết định | Vì sao |
|---|---|
| **ALB round robin** | Các request ngắn và tương đối đồng đều, nên round robin đủ tốt và dễ đoán. *Nếu sau này có request dài bất thường, như upload ảnh, thì có thể chuyển sang `least_outstanding_requests`.* |
| **`target-type: ip`** | ALB gửi thẳng vào IP pod, bỏ qua bước NodePort và kube-proxy. Bớt một chặng mạng, không bị dội request qua node khác, và readiness của pod có hiệu lực ngay ở ALB. |
| **Không sticky session** | Hệ thống được thiết kế **không giữ trạng thái trong pod** (trạng thái nằm ở Redis, khoá ký dùng chung). Sticky sẽ làm tải lệch về vài pod và mất phiên khi pod chết. Không cần thì không bật. |
| **Gateway là cửa duy nhất** | Gom xác thực, correlation-id, metrics và kiểm tra vé phòng chờ về một chỗ. Các service phía sau không phải lặp lại logic này. |
| **NetworkPolicy chặn hết mặc định** | Mô hình *zero-trust*: một pod bị chiếm cũng không gọi tuỳ ý sang service khác. Riêng phòng chờ chỉ nhận request từ gateway, nên không ai bỏ qua được gateway. |

### 8.13. Vì sao đặt timeout, retry và circuit breaker như vậy?

- **Timeout 10 giây:** không để request treo vô hạn giữ kết nối của gateway. Đủ dài cho thao tác đặt vé chạy giao dịch.
- **Retry 1 lần, chỉ khi lỗi mạng:** lỗi mạng thoáng qua (pod vừa bị thay, kết nối bị reset) thường thành công ở lần thứ hai. Chỉ retry **1 lần** để tránh *retry storm*: lúc service đang quá tải, retry nhiều lần sẽ nhân tải lên. *(Lỗ hổng retry cả `POST` đã ghi ở mục 1.7.)*
- **Circuit breaker:** service đã chết thì **trả lỗi ngay** thay vì để mọi request chờ 10 giây. Người dùng nhận lỗi nhanh, và service có 15 giây để hồi phục mà không bị dồn thêm tải.
- **Lưu trong bộ nhớ từng pod:** đơn giản, không phụ thuộc Redis. Mỗi pod tự đếm thì phản ứng chậm hơn một chút, nhưng chấp nhận được.

### 8.14. Vì sao rate limit tạo booking đếm theo user, còn đăng nhập đếm theo IP?

- **Đăng nhập:** chưa biết người dùng là ai nên chỉ đếm được theo IP. Mục đích là chặn dò mật khẩu.
- **Tạo booking và thanh toán:** đã đăng nhập, nên **đếm theo user**. Ở Việt Nam, rất nhiều người dùng chung một IP công khai (mạng di động CGNAT, ký túc xá, công ty). Đếm theo IP sẽ chặn oan cả trăm người thật chỉ vì một người spam.
- **Bộ đếm lưu ở Redis:** giới hạn đúng trên toàn hệ thống. Nếu mỗi pod tự đếm thì giới hạn thực tế bị nhân lên theo số pod.
- **Hai lớp bổ sung cho nhau:** phòng chờ kiểm soát **có bao nhiêu người** được vào, còn rate limit kiểm soát **mỗi người được bấm bao nhiêu lần**.

### 8.15. Vì sao cấu hình co giãn như vậy?

| Quyết định | Vì sao |
|---|---|
| Booking **tối thiểu 3 pod**, các service khác 2 | Booking là phần nóng nhất. 3 pod đủ rải trên 3 AZ, mất một AZ vẫn còn 2. |
| Booking **tăng nhanh** (gấp đôi hoặc +5 pod mỗi phút) | Tải lúc mở bán tăng theo cấp số. Tăng tuyến tính từng pod sẽ không kịp. |
| **Giảm chậm** (sau 5 phút) | Tránh *flapping*: tải dao động thì pod bị tạo rồi xoá liên tục, mỗi lần khởi động lại tốn tài nguyên. |
| Phòng chờ giảm chậm 5 phút | Người dùng vẫn đang hỏi trạng thái. Xoá pod quá sớm thì đợt hỏi tiếp theo lại thiếu pod. |
| PDB booking ≥ 2 | Khi nâng cấp hay bảo trì node, Kubernetes không được rút cạn booking. |
| Rải pod `maxSkew: 1` | Không dồn hết pod vào một node hay một AZ, tránh một điểm hỏng làm sập cả service. |
| Readiness tách khỏi liveness | Pod đang khởi động hoặc mất kết nối DB thì **ngừng nhận traffic** (readiness) chứ **không bị khởi động lại** (liveness). Tránh vòng lặp restart khi DB chỉ chập chờn. |

**Phòng chờ và HPA bổ sung cho nhau.** Cổng tốc độ của phòng chờ giữ tải tăng từ từ, đủ chậm để HPA kịp thêm pod. Không có phòng chờ, HPA luôn chạy theo sau đỉnh tải.

### 8.16. Tóm tắt: mỗi lựa chọn đổi lấy cái gì

| Được | Phải trả |
|---|---|
| Không giữ trạng thái trong pod, co giãn tự do | Phụ thuộc Redis, Redis phải HA |
| Không vượt hạn mức nhờ Lua nguyên khối | Logic nằm trong script Lua, khó test hơn JavaScript |
| Không lãng phí suất nhờ "hỏi mới cho vào" | Tốc độ cho vào không đều tuyệt đối |
| Polling đơn giản, hợp với round robin | Trễ tối đa 5 giây, nhiều request nhỏ |
| JWT kiểm tra không cần hỏi Redis | Không thu hồi được token trước hạn, khoá HMAC dùng chung |
| Hàng theo giỏ vé linh hoạt | Hạn mức không chặt theo từng event |

> **Nguyên tắc xuyên suốt:**
> 1. **Không giữ trạng thái trong pod** để co giãn được.
> 2. **Mọi thao tác tranh chấp phải nguyên khối** để đúng.
> 3. **Mọi thứ phải tự hết hạn** để hệ thống tự hồi phục.
> 4. **Chặn sớm nhất có thể** để tiết kiệm tài nguyên.

---

**Mã nguồn đối chiếu**
- `backend/services/waiting-room/src/waitingRoomService.js`: join, đoạn Lua admission, getStatus
- `backend/shared/waitingRoomToken.js`: ký và kiểm tra JWT
- `backend/microservices/api-gateway/server.js`: `requireWaitingRoomAccess`
- `infra/k8s/base/ingress-aws-alb.yaml`: ALB
- `infra/k8s/base/hpa.yaml`: tự co giãn
