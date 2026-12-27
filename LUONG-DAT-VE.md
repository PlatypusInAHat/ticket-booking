# Luồng đặt vé trên web TicketStage

**Đăng nhập → mở sự kiện → qua phòng chờ → chọn vé hoặc ghế → tạo đơn và giữ vé → thanh toán → nhận vé → check-in.**

Ví dụ, Lan muốn mua hai ghế cho sự kiện A. Khi được phòng chờ cấp lượt, Lan có thể mở màn chọn ghế. Khi thêm hai ghế vào giỏ, lựa chọn mới được lưu trên web. Đến lúc xác nhận mua, Catalog kiểm tra và giữ ghế, Booking lưu đơn `pending`. Sau khi backend xác nhận giao dịch thành công, đơn chuyển sang `confirmed`.

## 1. Request đi qua những dịch vụ nào?

| Hành động | Đường đi | Kết quả |
|---|---|---|
| Đăng nhập | Web → Gateway → Auth | Có phiên đăng nhập và JWT của tài khoản. |
| Bấm vào sự kiện | Web → Gateway → Catalog | Lấy thông tin sự kiện và ID thật để xin lượt. |
| Vào hàng và hỏi vị trí | Web → Gateway → Waiting Room → Redis | Nhận mã lượt chờ, sau đó nhận quyền vào chọn vé. |
| Chọn vé | Web → Gateway → Catalog | Tải hạng vé, chọn số lượng hoặc ghế rồi đưa vào giỏ. |
| Xác nhận mua | Web → Gateway → Booking → Catalog, rồi Booking → MongoDB | Giữ tồn và lưu đơn có hạn thanh toán. |
| Thanh toán | Web → Gateway → Booking → VNPay/MoMo; nhà cung cấp gửi kết quả về Booking qua Gateway | Backend kiểm tra giao dịch và xác nhận đơn. |
| Đồng bộ | Booking → outbox → RabbitMQ → các subscriber | Check-in cập nhật dữ liệu quét vé. Notification xử lý thông báo theo sự kiện. |
| Quét tại cổng | Thiết bị nhân viên → Gateway → Check-in | Kiểm tra pass và ghi nhận khách vào cổng. |

Gateway chuyển HTTP request đến service sở hữu API. Booking gọi Catalog qua HTTP nội bộ vì cần biết ngay có giữ được ghế hay không. Các thay đổi như `payment.completed` được chuyển qua RabbitMQ vì các service khác có thể xử lý sau. [Gateway](backend/microservices/api-gateway/server.js) · [Điểm khởi động Booking](backend/microservices/booking-service/server.js)

## 2. Đăng nhập và mở sự kiện

1. `handleSubmit()` trong `Login.tsx` gọi `authAPI.login()` → `POST /api/auth/login`. `authService.login()` kiểm tra tài khoản, mật khẩu và dùng `generateTokens()` cấp token. Web gọi `loginSuccess()` để lưu phiên. Nếu Lan bấm sự kiện trước khi đăng nhập, Login đưa Lan trở lại đúng sự kiện sau khi xác thực. [Login.tsx](frontend/src/pages/Login.tsx) · [authService.js](backend/services/auth/src/services/authService.js)
2. `EventDetail()` đọc ID hoặc slug từ URL và kiểm tra tài khoản. Bên trong `AdmittedEvent`, `loadEvent()` gọi `eventsAPI.getEventById()` để lấy ID thật. Web kết hợp ID sự kiện đang xem với tập ID trong giỏ rồi gọi `enterEvent()`. **Lệnh tải hạng vé `ticketsAPI.getAll()` nằm sau `await enterEvent(...)`.** [EventDetail.tsx](frontend/src/pages/EventDetail.tsx)

## 3. Phòng chờ cấp lượt như thế nào?

### Ba mã đi qua ba bước khác nhau

| Mã | Ai cấp? | Dùng cho việc gì? |
|---|---|---|
| JWT đăng nhập | Auth | Xác định tài khoản khi gọi API. |
| `entryToken` | `join()` trong Waiting Room | Tra lượt chờ ở `GET /api/waiting-room/:entryToken/status`. |
| `accessToken` của phòng chờ | `getStatus()` khi lượt được cấp | Web mở phần chọn vé rồi gửi token qua header `x-waiting-room-token` khi tạo đơn. |

### Bước A — `enterEvent()` và `join()`

`enterEvent()` gọi `readAdmission()` để tìm quyền đã lưu trong `sessionStorage` của tab. Đúng tài khoản, còn hạn và bao phủ đủ tập sự kiện thì dùng lại ngay. Nếu cần quyền mới, web lấy fingerprint thiết bị và gọi `POST /api/waiting-room/join`. [eventAdmission.ts](frontend/src/utils/eventAdmission.ts)

Router chạy `requireUser()` để xác thực JWT, rồi `validate()` kiểm tra input gồm 1–10 ID sự kiện và fingerprint. Handler lấy `userId` từ JWT và gọi `join({ eventIds, userId, fingerprint })`. [routes.js](backend/services/waiting-room/src/routes.js)

`normalizeEventIds()` bỏ ID trùng và sắp xếp. `campaignIdFor()` băm cả tập ID thành mã hàng. Vì vậy `[A, B]` và `[B, A]` vào cùng hàng, còn `[A]` thuộc hàng khác. `identityHash()` kết hợp tài khoản và fingerprint để tìm lại lượt trong hàng đó. Nếu entry đang chờ hoặc đã được cấp và còn hạn, `join()` trả lại mã cũ. Nếu cần tạo mới, hàm sinh `entryId`, ghi hash trạng thái `waiting`, đưa entry vào sorted set theo thời điểm đến và đặt TTL. `SET NX` giúp chọn một ánh xạ khi hai yêu cầu join cùng lúc; code dọn entry thừa. Web nhận `202` với `entryToken` và `campaignId`. [waitingRoomToken.js](backend/shared/waitingRoomToken.js) · [waitingRoomService.js](backend/services/waiting-room/src/waitingRoomService.js)

### Bước B — `getStatus()` và đoạn Lua `admissionScript`

Mỗi lần web hỏi `status`, `getStatus(entryId)` đọc entry rồi gọi `redis.eval(admissionScript, ...)`. **Chính lần hỏi này có thể cấp lượt.** Script xét và cập nhật trong cùng một lần thực thi của Redis để nhiều request đồng thời không cùng lấy chỗ cuối.

| Key tạo bởi | Redis lưu gì? | Dùng thế nào? |
|---|---|---|
| `entryKey(id)` | Hash chứa trạng thái, người dùng, sự kiện và thời gian vào | Xác định entry còn tồn tại và đang `waiting` hay `admitted`. |
| `queueKey(campaign)` | Sorted set các entry đang chờ | `ZRANK` lấy thứ hạng. Entry được cấp lượt thì được lấy ra khỏi hàng. |
| `activeKey(campaign)` | Các lượt active, score là thời điểm hết hạn | Dọn lượt hết hạn rồi đếm bao nhiêu lượt mua còn hiệu lực. |
| `recentKey(campaign)` | Các lượt vừa cấp, score là thời điểm cấp | Đếm lượt cấp trong cửa sổ trượt 60 giây. |

Script dọn các mốc cũ trước. Với một entry đang chờ, **cả ba điều kiện** sau phải đúng mới được vào màn mua vé:

1. **Còn sức chứa** — số lượt active nhỏ hơn `CAPACITY`, mặc định 200 cho mỗi hàng.
2. **Còn lượt cấp mới** — số lượt đã cấp trong 60 giây vừa qua nhỏ hơn `ADMISSION_RATE`, mặc định 120 cho mỗi hàng.
3. **Đủ gần đầu hàng** — thứ hạng tính từ 0 nhỏ hơn `max(1, ceil(ADMISSION_RATE / 60))`. Với mức 120, hai vị trí đầu đủ điều kiện xét. Script xét entry đang hỏi nên thứ tự cấp trong nhóm đầu còn phụ thuộc lúc mỗi khách hỏi trạng thái.

Ví dụ, nếu có 120 lượt active và cả 120 đều vừa được cấp trong 60 giây, vẫn còn 80 chỗ theo sức chứa. Lan ở đầu hàng vẫn đợi một mốc cấp cũ rời cửa sổ 60 giây. Ngược lại, nếu hàng trống và cả ba điều kiện đều đạt, Lan có thể vào ngay ở lần hỏi đầu tiên.

- `waiting` → trả vị trí, số lượt active, thời gian ước lượng và `retryAfterSeconds` mặc định 5 giây. Web cập nhật màn chờ rồi hỏi lại. Vòng lặp web chờ tối đa 30 phút.
- `admitted` → chuyển entry từ `queue` sang `active`, ghi vào `recent`. `signAccessToken()` ký JWT gắn với tài khoản, entry và tập sự kiện. Quyền mua mặc định 10 phút. Hỏi lại khi đã active vẫn dùng mốc hết hạn ban đầu.
- Entry mất hoặc hết hiệu lực → API status trả `404`. Khi khách rời trang sự kiện, frontend dừng vòng hỏi qua `AbortSignal`. Các key Redis có thời hạn riêng. [Logic Redis](backend/services/waiting-room/src/waitingRoomService.js) · [Màn chờ](frontend/src/components/WaitingRoom.tsx)

### Ai được vào trước? Ví dụ ba người trong cùng hàng

`join()` ghi `entryId` vào Redis Sorted Set bằng `ZADD`. Điểm xếp hàng là `Date.now() * 1000 + Math.floor(Math.random() * 1000)`. Redis duy trì thứ tự theo điểm tăng dần ngay khi thêm entry. Người đến ở mili giây sớm hơn đứng trước; nếu đến cùng mili giây, phần ngẫu nhiên có thể quyết định thứ tự. `entryToken` chính là ID để tra lượt này.

Giả sử cả ba đã vào hàng lúc chưa có suất. Lan đứng hạng 0, Minh hạng 1, An hạng 2. Giờ có đúng một suất và còn hạn mức cấp lượt. Với cấu hình mặc định, Lua xét hai vị trí đầu (`rank < 2`).

1. An hỏi `status` trước. `ZRANK queueKey entryIdCuaAn` trả `2`, nên An tiếp tục chờ ở vị trí hiển thị số 3.
2. Minh hỏi tiếp. `ZRANK` trả `1`. Minh thuộc nhóm được xét và còn suất, nên Lua cấp quyền, dùng `ZREM` lấy Minh ra khỏi hàng rồi ghi Minh vào `active` và `recent`.
3. Lan hỏi sau. Dù đứng hạng 0, Lan phải đợi suất tiếp theo vì Minh đã lấy suất cuối.

Như vậy **thứ tự đứng trong hàng** do điểm lúc `join()` quyết định, còn **thứ tự được cấp lượt trong nhóm đầu** phụ thuộc request `status` nào được Redis xử lý trước. Mỗi request tra hạng của chính `entryId` bằng `ZRANK`. Backend không cần tải toàn bộ token về để so thời gian. [Xem `join()` và `admissionScript`](backend/services/waiting-room/src/waitingRoomService.js)

### Lần theo một lượt của Minh từ trình duyệt đến Redis

Giả sử Lan, Minh và An đang cùng chờ sự kiện A. Các mã `eLan`, `eMinh`, `eAn` dưới đây viết ngắn để dễ đọc. Trong code, `join()` sinh mỗi mã từ 24 byte ngẫu nhiên. Mã cho biết **lượt nào** đang hỏi. Điểm `score` đi kèm lượt trong sorted set mới quyết định **lượt đó đứng đâu**.

| Khi nào? | Code chạy ở đâu? | Redis hoặc trình duyệt làm gì? |
|---|---|---|
| Minh bấm sự kiện | `EventDetail.tsx` → `loadEvent()` → `enterEvent()` | Web lấy ID sự kiện. Nếu tab chưa có quyền hợp lệ, gọi `POST /api/waiting-room/join`. |
| Minh được xếp vào hàng | `waitingRoomService.js` → `join()` | Ghi hash riêng cho `eMinh`. `ZADD` thêm cặp `(score, eMinh)` vào `queueKey(campaignId)`. Nếu tài khoản và thiết bị đang có lượt hợp lệ trong campaign này, trả lại lượt cũ. |
| Tab của Minh hỏi đến lượt chưa | `enterEvent()` → `waitingRoomAPI.getStatus(entryToken)` → backend `getStatus(eMinh)` | Backend đọc hash để biết campaign, sau đó truyền đúng key của hàng và đúng `eMinh` vào Lua. |
| Redis xét Minh | `admissionScript` → `ZRANK` và `ZCARD` | `ZRANK` lấy hạng của Minh ngay trong hàng đã sắp. `ZCARD` đếm lượt active và lượt cấp gần đây sau khi dọn các mốc hết hạn. |
| Minh đủ điều kiện | `admissionScript` → `ZREM`, `ZADD`, `HSET` | Lấy `eMinh` ra khỏi `queue`, thêm vào `active` và `recent`, đổi `state` thành `admitted`. Các lệnh này cùng nằm trong một lần chạy Lua. |
| Minh thấy màn chọn vé | `getStatus()` → `signAccessToken()` → `enterEvent()` → `loadEvent()` | Response của chính request đang hỏi mang về `accessToken`. Web lưu quyền trong tab, kết thúc hàm `enterEvent()` rồi mới gọi `ticketsAPI.getAll()`. |

**Theo dõi số liệu ở lần hỏi quyết định.** Giả sử trước khi xét Minh, Redis có `queue = [eLan, eMinh, eAn]`, `active = 199` và `recent = 119`. Các số này minh họa cấu hình mặc định, sau bước dọn hết hạn.

```text
ZRANK queue eMinh  → 1      Minh đứng thứ hai (Redis đếm từ 0)
ZCARD active       → 199    Còn một suất so với giới hạn 200
ZCARD recent       → 119    Còn một lượt cấp so với giới hạn 120

Điều kiện Lua: 1 < 2 và 199 < 200 và 119 < 120 → cấp lượt cho Minh
Sau lần xét: queue = [eLan, eAn], active = 200, recent = 120
```

Đến request kế tiếp, Lan vẫn đứng đầu nhưng cả hai giới hạn đã đầy. Nếu một mốc `recent` vừa ra khỏi cửa sổ 60 giây, số `recent` giảm còn 119. Lan vẫn phải đợi nếu cả 200 lượt `active` còn hạn. Khi cả hai giới hạn đều còn chỗ, lần hỏi tiếp theo của một khách thuộc nhóm đầu mới có thể lấy suất. Giá trị `120 / 60 = 2` trong code xác định độ rộng **nhóm đầu được xét**; nhịp cấp thực tế còn tùy lúc khách hỏi và số suất còn trống.

### Ba câu thường gặp khi đọc file

**Hai khách hỏi cùng một lúc thì sao?** Cả hai request có thể tới hai process Waiting Room khác nhau, nhưng trong kiến trúc của dự án, các process cùng dùng Redis và cùng key cho campaign A. Redis xử lý trọn lần chạy Lua đầu tiên trước khi chạy lần tiếp theo. Người hỏi sau được xét trên số `active` và `recent` đã cập nhật. Vì vậy hai process cùng nhìn thấy một hàng và chỉ một khách có thể lấy suất cuối. [Kiến trúc Virtual Waiting Room](docs/architecture/waiting-room-architecture.md)

**F5 trang có mất chỗ hoặc được thêm 10 phút không?** Nếu đã được vào và quyền trong `sessionStorage` còn hợp lệ, `readAdmission()` dùng lại quyền. Nếu đang chờ, trang có thể gọi `join()` lại; ánh xạ `waiting-room:identity:<campaign>:<hash>` giúp tìm lại entry theo tài khoản, thiết bị và campaign. Ví dụ Redis cấp lượt lúc 12:00 với hạn 12:10. Một lần hỏi `status` lúc 12:09 trả thời gian còn lại khoảng một phút cùng `expiresAt` ban đầu. [Web lưu quyền](frontend/src/utils/eventAdmission.ts) · [Backend tính thời hạn](backend/services/waiting-room/src/waitingRoomService.js)

**Minh vừa mua xong thì suất active có trả ngay cho Lan không?** Booking lưu `security.waitingRoomEntryId` vào MongoDB để một lượt chỉ tạo được một đơn. Còn trong Redis, `active` giữ mốc hết hạn của quyền mua. Luồng tạo booking thành công không xóa ngay member đó khỏi `active`; một lần xét trạng thái sau mốc hết hạn sẽ dọn nó. Vì vậy số lượt active có thể lớn hơn số người đang nhìn màn chọn ghế. [Booking service](backend/services/booking/src/services/bookingService.js) · [Các token và luồng giữa dịch vụ](docs/technical/AZ_AND_TOKEN_FLOWS.md)

Tài liệu kỹ thuật gốc có sơ đồ hạ tầng và phân phối token. Riêng ví dụ TTL ở mục 9 của tài liệu gốc mô tả phiên bản cũ. Khi đọc luồng web hiện tại, dùng diễn tiến `12:00 → 12:09 → 12:10` ở trên và đối chiếu với `activeUntil` trong `getStatus()`.

## 4. Từ chọn ghế đến giữ ghế

Sau khi `enterEvent()` trả quyền hợp lệ, `loadEvent()` mới gọi `ticketsAPI.getAll()` để lấy các hạng vé của sự kiện. Lan chọn hai ghế. `handleAdd()` kiểm tra lại lượt và gọi `addToCart()` để lưu hạng vé, số lượng và mã ghế vào giỏ. Nếu quyền hết hạn khi màn hình sự kiện vẫn mở, bộ hẹn giờ kích hoạt lại bước xét quyền. [EventDetail.tsx](frontend/src/pages/EventDetail.tsx)

Tại Checkout, `handleSubmit()` kiểm tra thông tin xác minh nếu bật Turnstile, lấy fingerprint và gọi `readAdmission()` cho toàn bộ sự kiện trong giỏ. Nếu quyền đã hết hạn hoặc không đủ phạm vi, web quay về trang sự kiện. Nếu còn quyền, `bookingsAPI.create()` gửi `POST /api/bookings` kèm token, danh sách vé, ghế, thông tin người mua và phương thức thanh toán. [Checkout.tsx](frontend/src/pages/Checkout.tsx) · [API client](frontend/src/services/api.js)

| Bên xử lý | Hàm | Logic và kết quả |
|---|---|---|
| Gateway | `requireWaitingRoomAccess()` | Khi bật phòng chờ, kiểm tra JWT đăng nhập và `verifyAccessToken()`, đối chiếu chủ lượt, rồi chuyển entry ID và các event ID đã xác minh cho Booking. Thiếu token trả `428`; token sai chủ hoặc hết hạn trả `403`. |
| Booking, tầng HTTP | `authenticateToken` → `bookingCreateLimiter` → `verifyCheckoutBotProtection` → validator → `bookingController.createBooking()` | Kiểm tra tài khoản, tần suất, tín hiệu bot và dữ liệu vé. Controller đọc các header mà Gateway đã gắn và chuyển xuống tầng nghiệp vụ. |
| Booking gọi Catalog | `bookingService.createBooking()` → `catalogClient.reserveTickets()` | Sinh `reservationId` và hạn giữ vé. Catalog kiểm tra khả năng giữ số lượng hoặc ghế. Booking lấy giá, mã ghế và snapshot từ kết quả Catalog trả về. Đây là lúc hai ghế được giữ nếu còn trống. |
| Booking lưu MongoDB | `validatePromoCode()` → `createAdmissionPasses()` → `enforcePurchaseLimits()` → `booking.save()` và `publishBookingCreated()` | Đối chiếu tập sự kiện thực tế với token, tính giá, tạo pass, kiểm tra giới hạn mua rồi lưu đơn `pending` và sự kiện trong transaction. Đơn giữ `inventoryReservationId` để có thể trả tồn. |

Nếu token không bao phủ các vé thực tế, Booking gọi `catalogClient.releaseTickets()` để nhả tồn vừa giữ và trả `403`. `security.waitingRoomEntryId` có unique index cho chuỗi không rỗng. Nếu một lượt đã tạo đơn, nhánh lỗi trùng index trả `409` sau khi hoàn tác và nhả tồn. Khi đã nhận được booking thành công, web gọi `clearAdmission()` để bỏ token đã dùng trong tab. [Gateway](backend/microservices/api-gateway/server.js) · [Route booking](backend/services/booking/src/routes/bookings.js) · [Controller](backend/services/booking/src/controllers/bookingController.js) · [Nghiệp vụ Booking](backend/services/booking/src/services/bookingService.js) · [Nghiệp vụ tồn vé](backend/services/catalog/src/services/catalogInventoryService.js)

## 5. Thanh toán và xử lý đơn hết hạn

1. Với VNPay hoặc MoMo, web gửi `POST /api/payment/session` kèm `bookingId`. `createPaymentSession()` kiểm tra đơn còn có thể thanh toán và chọn `createVnpayPaymentSession()` hoặc `createMomoPaymentSession()`. Web nhận URL rồi gọi `redirectToGateway()` để mở cổng thanh toán. [Checkout.tsx](frontend/src/pages/Checkout.tsx) · [paymentService.js](backend/services/booking/src/services/paymentService.js)
2. MoMo gửi kết quả đến `POST /api/payment/webhooks/momo`; VNPay dùng `GET /api/payment/webhooks/vnpay`. Controller chuyển vào `handleMomoWebhook()` hoặc `handleVnpayResult()`. Nhánh giao dịch hợp lệ và thành công gọi `completeBookingPayment()`, ghi nhận thanh toán, xác nhận đơn rồi phát `payment.completed`. Trạng thái cần đọc trong Booking là `paymentStatus = completed` và `bookingStatus = confirmed`. [Route thanh toán](backend/services/booking/src/routes/payment.js) · [Controller thanh toán](backend/services/booking/src/controllers/paymentController.js)
3. Nếu Lan bỏ dở thanh toán, `startBookingExpirationWorker()` chạy nền để tìm đơn `pending` quá hạn. `expirePendingBooking()` xử lý hết hạn và trả tồn. **Hạn vào mua** bắt đầu lúc Waiting Room cấp lượt; **hạn giữ ghế** bắt đầu ở bước tạo đơn. Hai mốc này phục vụ hai việc khác nhau. [Khởi động worker](backend/microservices/booking-service/server.js) · [bookingService.js](backend/services/booking/src/services/bookingService.js)

## 6. Nhận vé và quét tại cổng

Web lấy danh sách pass của đơn qua `GET /api/bookings/:id/passes`. Các route con cho phép lấy QR hoặc barcode theo `passId`. Sau khi Booking ghi sự kiện vào outbox, `publishOutboxBatch()` chuyển các bản ghi chờ sang RabbitMQ. Nếu broker tạm lỗi, worker có thể gửi lại sau. [Route pass](backend/services/booking/src/routes/bookings.js) · [outboxPublisher.js](backend/shared/outboxPublisher.js)

Ở Check-in, `startCheckinSubscribers()` đăng ký nhận các sự kiện như `booking.created`, `payment.completed`, `booking.cancelled` và `booking.expired`. `toCheckInBookingProjection()` ánh xạ dữ liệu booking sang bản ghi cục bộ để quét vé. Vì đi qua hàng đợi sự kiện, dữ liệu ở cổng có thể cập nhật sau thời điểm Booking xác nhận đơn. Notification xử lý các thông báo và email ở luồng nền riêng. [checkinSubscribers.js](backend/subscribers/checkinSubscribers.js)

Khi Lan đến cổng, nhân viên dùng tài khoản `staff` hoặc `admin`. `scanInputRules()` kiểm tra mã quét và thông tin thiết bị. `POST /api/checkin/validate` gọi `checkinController.validatePass` để kiểm tra vé. `POST /api/checkin` gọi `checkinController.checkInPass` để ghi nhận lượt vào. [Route check-in](backend/services/checkin/src/routes/checkin.js)

## 7. Tra từng hàm theo đường đi của request

Mỗi hàng dưới đây là một điểm có thể đặt breakpoint. Cột giữa cho biết dữ liệu cần nhìn khi dừng ở đó. Cột cuối cho biết điều gì xảy ra tiếp theo. Những hàm trùng tên được phân biệt bằng file và vai trò của bên gọi.

### 7.1 Từ nút đăng nhập tới màn chọn vé

| Hàm trong mã nguồn | Ai gọi và truyền gì? | Xử lý xong thì đi đâu? |
|---|---|---|
| [handleSubmit](frontend/src/pages/Login.tsx) của **Login** | Form đăng nhập truyền sự kiện submit. Hàm lấy email và mật khẩu từ state. | Gọi `authAPI.login`, lưu thông tin phiên bằng `loginSuccess`, rồi điều hướng về sự kiện khách đã mở. |
| [login](backend/services/auth/src/services/authService.js#L87) | Phía Auth nhận email và mật khẩu từ request đăng nhập. | Sau khi xác thực thông tin tài khoản, gọi `generateTokens` để chuẩn bị phiên mà web sẽ dùng cho các API tiếp theo. |
| [EventDetail](frontend/src/pages/EventDetail.tsx) | React Router mở `/events/:id`. `id` có thể là slug. | Kiểm tra tài khoản. Khi cần đăng nhập, lưu sự kiện đích vào state điều hướng; khi đã đăng nhập, render `AdmittedEvent`. |
| [loadEvent](frontend/src/pages/EventDetail.tsx) | Effect của `AdmittedEvent` chạy khi mở hoặc đổi sự kiện, đổi phạm vi giỏ hoặc xét lại lượt. | Gọi Catalog để giải slug thành ID, gộp các ID sự kiện rồi `await enterEvent(...)`. Chỉ sau khi nhận quyền mới gọi `ticketsAPI.getAll()` để tải hạng vé. |
| [enterEvent](frontend/src/utils/eventAdmission.ts#L19) | `loadEvent` truyền `userId`, `eventIds`, tín hiệu hủy và callback cập nhật màn chờ. | Trả một đối tượng `Admission`. Khi chưa có lượt hợp lệ, hàm join, hỏi status, cập nhật giao diện lúc chờ và lưu quyền vào tab khi được cấp. |
| [readAdmission](frontend/src/utils/eventAdmission.ts#L9) | `enterEvent`, `handleAdd` và Checkout đều gọi; mỗi nơi truyền tài khoản và tập sự kiện cần kiểm tra. | Đọc `sessionStorage`, kiểm tra chủ lượt, hạn dùng và độ bao phủ của token. Trả quyền dùng lại được hoặc `null` để bên gọi xử lý. |

### 7.2 Bên trong một lần join và một lần hỏi status

| Hàm hoặc đoạn xử lý | Dữ liệu cần nhìn | Quyết định trong hàm |
|---|---|---|
| [requireUser](backend/services/waiting-room/src/routes.js) | Header `Authorization` của request join hoặc status. | Kiểm tra JWT đăng nhập và đặt payload vào `req.user`; lỗi xác thực trả `401`. |
| [validate](backend/services/waiting-room/src/routes.js) | Kết quả validator của route. | Input sai trả `400`. Với join hợp lệ, handler lấy `eventIds`, fingerprint và ID người dùng rồi gọi hàm nghiệp vụ bên dưới. |
| [join](backend/services/waiting-room/src/waitingRoomService.js) | Tập sự kiện và cặp tài khoản–thiết bị. | Nếu ánh xạ Redis trỏ tới lượt còn dùng được thì trả lại lượt đó. Nếu cần lượt mới, tạo entry, xếp vào sorted set và trả `{ entryToken, campaignId }`. |
| [campaignIdFor](backend/shared/waitingRoomToken.js) | Cả tập `eventIds`. | Chuẩn hóa tập ID trước khi băm để hai request có cùng sự kiện nhưng thứ tự khác nhau vẫn tìm cùng hàng. |
| [identityHash](backend/services/waiting-room/src/waitingRoomService.js) | `userId` và fingerprint. | Tạo phần định danh trong key `waiting-room:identity:<campaign>:<hash>`. Key này giúp một lần join lặp tìm lại entry trước. |
| [getStatus](backend/services/waiting-room/src/waitingRoomService.js) | Handler status truyền `entryId`; Redis trả hash chứa `campaignId`. | Gọi Lua với bốn key theo thứ tự **queue, active, entry, recent**. Kết quả Lua quyết định trả `404`, vị trí chờ hay token. |
| [admissionScript](backend/services/waiting-room/src/waitingRoomService.js) | Đặt mắt ở `ZRANK`, hai lệnh `ZCARD` rồi điều kiện `if active < ...`. | Xét entry đang hỏi. Khi cấp, `ZREM` lấy entry khỏi queue, `ZADD` ghi vào active và recent, `HSET` cập nhật trạng thái. Các request khác nhìn thấy trạng thái sau lần cập nhật này. |
| [signAccessToken](backend/shared/waitingRoomToken.js) | `getStatus` truyền entry, tập sự kiện, người dùng, fingerprint hash và thời gian còn lại. | Ký JWT mà trình duyệt nhận qua response HTTP của lần hỏi status. `loadEvent` lúc này mới tiếp tục tải vé. |

**Cách đọc kết quả Lua trong debugger.** `getStatus` tách mảng trả về thành `[admitted, position, active, activeUntil]`. Với `[0, 3, 199]`, người hỏi còn đứng vị trí số 3 và có 199 lượt active. Với `[1, 0, 200, T]`, người hỏi đã được vào, `position = 0` là giá trị trả cho lượt admitted, còn `T` là thời điểm quyền hết hạn tính bằng mili giây. Với mã đầu `-1`, hàm trả lỗi entry mất hoặc hết hạn. Giá trị `position` trong response và `rank` nội bộ có quy ước khác nhau; Redis đếm rank từ 0, còn nhánh waiting trả `rank + 1` để hiển thị.

### 7.3 Từ lựa chọn trong giỏ tới bản ghi Booking

| Hàm trong mã nguồn | Ai gọi và truyền gì? | Thay đổi dữ liệu ở đâu? |
|---|---|---|
| [handleAdd](frontend/src/pages/EventDetail.tsx#L129) | Nút thêm vào giỏ truyền lựa chọn hiện tại qua state của trang. | Kiểm tra hạng vé, số lượng, ghế và quyền còn hạn rồi dispatch `addToCart`. Hai ghế Lan bấm lúc này nằm trong giỏ của web. |
| [handleSubmit](frontend/src/pages/Checkout.tsx#L117) của **Checkout** | Khách xác nhận thông tin nhận vé và phương thức trả tiền. | Tạo payload từ giỏ, lấy token còn hạn rồi gọi `bookingsAPI.create`. Sau khi nhận booking, hàm chuyển sang bước thanh toán bằng `booking._id`. |
| [requireWaitingRoomAccess](backend/microservices/api-gateway/server.js) | Gateway nhận `POST /api/bookings` cùng JWT đăng nhập và token phòng chờ. | Khi bật gate, xác minh cả hai token, so chủ lượt, rồi chuyển `entryId` và danh sách sự kiện đã xác minh qua header nội bộ. |
| [createBooking](backend/services/booking/src/controllers/bookingController.js) ở **controller** | Router đã chạy xác thực, rate limit, bot protection và validation trước khi gọi. | Gom `req.body`, `req.user`, thông tin chống bot và hai header waiting room thành đầu vào cho service. |
| [createBooking](backend/services/booking/src/services/bookingService.js) ở **service** | Nhận dữ liệu đơn, người dùng và thông tin quyền từ controller. | Tạo ID giữ tồn, gọi Catalog, kiểm tra sự kiện thật từ Catalog, tính tiền rồi lưu booking, lịch sử và thông tin lượt đã dùng. |
| [reserveTickets](backend/services/booking/src/services/catalogClient.js#L27) | Booking service truyền các mục vé yêu cầu cùng `userId`, `expiresAt` và `reservationId`. | Đây là client HTTP bên Booking. Nó chuyển yêu cầu sang Catalog; giá và số lượng giữ thành công từ response được dùng để dựng các mục vé của đơn. |
| [createAdmissionPasses](backend/services/booking/src/services/bookingService.js) | `createBooking` truyền các mục vé đã giữ và thông tin người nhận. | Tạo các pass nằm trong đơn để sau này hiển thị QR/barcode và check-in. `pass` tại đây là vé vào sự kiện; quyền phòng chờ đã được xử lý ở bước trước. |
| [releaseTickets](backend/services/booking/src/services/catalogClient.js#L36) | Nhánh bù trừ truyền các mục đã giữ và ID giữ tồn, chẳng hạn khi tập sự kiện không khớp quyền hoặc việc lưu đơn thất bại. | Gọi lại Catalog để giải phóng đúng lần giữ. Điều này cần thiết vì ghi MongoDB của Booking và giữ tồn ở Catalog là hai thao tác ở hai service. |
| [clearAdmission](frontend/src/utils/eventAdmission.ts#L17) | Checkout gọi sau khi đã nhận booking. | Xóa bản lưu token trong tab. Việc ngăn cùng một lượt tạo hai đơn ở backend dựa vào unique index trên `security.waitingRoomEntryId`. |

### 7.4 Từ đơn pending tới giao dịch hoàn tất và quét tại cổng

| Hàm trong mã nguồn | Đầu vào và nhánh xử lý | Bước tiếp theo |
|---|---|---|
| [createPaymentSession](backend/services/booking/src/services/paymentService.js#L566) | Nhận ID đơn, phương thức hoặc nhà cung cấp, người dùng và thông tin request. | Kiểm tra đơn còn có thể thanh toán rồi chọn luồng tạo phiên VNPay hoặc MoMo. Web dùng URL trả về để mở cổng. |
| [handleMomoWebhook](backend/services/booking/src/services/paymentService.js#L708) và [handleVnpayResult](backend/services/booking/src/services/paymentService.js#L774) | Kết quả từ mỗi nhà cung cấp có bộ trường và chữ ký riêng. | Nhánh thành công hợp lệ chuyển về cùng nghiệp vụ `completeBookingPayment`. Khi đọc log, theo `bookingId` và tham chiếu giao dịch của provider. |
| [completeBookingPayment](backend/services/booking/src/services/paymentService.js#L249) | Đối chiếu đơn, thông tin giao dịch và tình trạng giữ vé. | Ghi nhận kết quả thanh toán, chuyển đơn sang confirmed và gọi `publishPaymentCompleted`. Đây là nơi theo dõi khi cổng đã báo giao dịch thành công. |
| [expirePendingBooking](backend/services/booking/src/services/bookingService.js#L306) | Worker hoặc luồng kiểm tra thanh toán gặp đơn pending đã quá hạn. | Xử lý hết hạn và phát thông tin giải phóng đơn để hoàn lại phần tồn liên quan. |
| [publishOutboxBatch](backend/shared/outboxPublisher.js) | Worker lấy một nhóm sự kiện đang đợi trong outbox. | Gửi sự kiện qua broker. Nhờ vậy request thanh toán và việc Check-in nhận dữ liệu có thể hoàn thành ở hai thời điểm khác nhau. |
| [toCheckInBookingProjection](backend/subscribers/checkinSubscribers.js) | Subscriber nhận dữ liệu booking từ sự kiện. | Ánh xạ các trường mà cổng quét cần sang dữ liệu cục bộ, gồm trạng thái booking, thanh toán và pass. |
| [validatePass](backend/services/checkin/src/controllers/checkinController.js) và [checkInPass](backend/services/checkin/src/controllers/checkinController.js) | Router nhận mã quét từ nhân viên đã được phân quyền. | Endpoint `POST /api/checkin/validate` kiểm tra pass. `POST /api/checkin` xử lý ghi nhận khách thực sự vào cổng. |

## Đường đọc ngắn trong IDE

Để theo màn mua vé, mở `EventDetail.tsx`, tìm `await enterEvent`, đi vào `eventAdmission.ts`, rồi lần theo `join()` → `getStatus()` → `admissionScript`. Quay về `EventDetail.tsx` sẽ thấy đúng dòng tải vé sau khi được cấp lượt. Để theo một giao dịch, bắt đầu ở `Checkout.handleSubmit()`, đi tới `bookingService.createBooking()` và `catalogClient.reserveTickets()`, sau đó theo `bookingId` qua `createPaymentSession()` và `completeBookingPayment()`.
