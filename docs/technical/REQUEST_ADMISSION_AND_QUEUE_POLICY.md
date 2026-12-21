# Kiến trúc tiếp nhận request và cơ chế hàng chờ

## 1. Cách đọc tài liệu

Trong hệ thống TicketStage, khái niệm “hàng chờ” thực tế bao gồm hai cơ chế có mục đích khác nhau. Cơ chế thứ nhất là **Virtual Waiting Room**, dùng để kiểm soát số lượng người được bước vào quy trình mua vé trong thời điểm hot sale. Cơ chế thứ hai là **Booking Execution Queue**, dùng để giới hạn số nghiệp vụ tạo booking chạy đồng thời bên trong booking-service.

Hai cơ chế này không thể thay thế cho nhau. Virtual Waiting Room điều tiết người dùng trước khi request tạo booking được chấp nhận. Booking Execution Queue chỉ bảo vệ phần xử lý nội bộ khi request đã đi vào booking-service. Cả hai cũng không phải nguồn dữ liệu tồn kho. Nguồn sự thật cuối cùng về số vé còn lại vẫn là atomic inventory reservation trong catalog-service.

Luồng rút gọn của hệ thống là:

```text
Người dùng
  -> Cloudflare/WAF và Load Balancer
  -> API Gateway
  -> Virtual Waiting Room trên Redis
  -> Admission Token
  -> Booking Service
  -> Catalog Service atomic reservation
  -> Payment Provider
  -> Outbox và Event Broker
```

## 2. Request đi vào hệ thống như thế nào?

Client không gọi trực tiếp auth-service, catalog-service hoặc booking-service. Mọi request public đi qua API Gateway. Gateway tạo hoặc tiếp nhận `x-correlation-id`, áp dụng các kiểm tra chung, xác thực access token nếu endpoint yêu cầu, sau đó định tuyến đến service phù hợp.

Cloudflare hoặc lớp WAF phía trước chịu trách nhiệm lọc một phần traffic xấu, giới hạn request theo IP hoặc fingerprint, challenge bot và hấp thụ các burst HTTP đơn giản. Lớp này không được xem là hàng chờ mua vé. Nó chỉ giúp giảm traffic không hợp lệ trước khi request tới hệ thống AWS/Kubernetes.

API Gateway chịu trách nhiệm routing, timeout, retry có giới hạn, circuit breaker và kiểm tra waiting-room token đối với request tạo booking. Gateway không giữ trạng thái hàng chờ trong memory. Vì vậy khi một request đi vào gateway pod khác, nó vẫn có thể được xử lý chính xác nhờ Redis và JWT dùng chung.

Các request đọc dữ liệu, chẳng hạn như lấy danh sách event hoặc lấy chi tiết một event, không phải đi qua admission gate. Chúng vẫn chịu rate limit và timeout, nhưng không cần chờ trong waiting room. Việc cho read path đi thẳng giúp người dùng còn đang xếp hàng vẫn có thể xem thông tin event, giá vé và hướng dẫn mua.

Request tạo booking là request nhạy cảm nhất. Khi `WAITING_ROOM_ENABLED=true`, gateway chỉ cho phép request `POST /api/bookings` đi tiếp nếu request chứa cả access token của user và admission token do waiting-room-service cấp. Nếu thiếu admission token, gateway trả `428 WAITING_ROOM_REQUIRED`. Nếu token không hợp lệ, hết hạn hoặc thuộc user khác, gateway trả `403 WAITING_ROOM_TOKEN_INVALID`.

## 3. Virtual Waiting Room hoạt động ra sao?

Virtual Waiting Room được triển khai trong waiting-room-service. Trạng thái của nó nằm trên Redis dùng chung, không nằm trong biến của một pod. Đây là điều kiện bắt buộc để nhiều replica cùng nhìn thấy một thứ tự queue. Nếu mỗi pod có một queue memory riêng, user vào pod A sẽ có vị trí khác user vào pod B và hệ thống không thể bảo đảm admission công bằng.

Khi user bấm mua vé trong một campaign lớn, frontend trước hết gọi:

```http
POST /api/waiting-room/join
Authorization: Bearer <user-access-token>
Content-Type: application/json

{
  "eventIds": ["<event-id>"],
  "deviceFingerprint": "<opaque-device-fingerprint>"
}
```

waiting-room-service kiểm tra access token và giới hạn danh sách event. Sau đó service chuẩn hóa danh sách event bằng cách loại trùng và sắp xếp lại. Tập event đã chuẩn hóa được dùng để tính `campaignId`. Nhờ vậy, hai request tham chiếu cùng một campaign nhưng gửi thứ tự event khác nhau vẫn đi vào cùng một queue.

Service tiếp tục tạo identity hash từ user ID và device fingerprint. Hash này không được dùng để thay thế authentication; nó chỉ giúp phát hiện cùng một user/device đang join lại campaign. Nếu Redis đã có identity mapping trỏ đến entry còn ở trạng thái `waiting` hoặc `admitted`, service trả lại entry cũ thay vì tạo entry mới. Cơ chế này ngăn việc refresh trang liên tục làm một người chiếm nhiều vị trí.

Nếu chưa có entry, service tạo một mã ngẫu nhiên dài, lưu thông tin entry vào Redis và đưa entry vào sorted set của campaign. Score của entry được tạo từ timestamp lúc join cộng với một tie-breaker nhỏ. Entry đến sớm thường có score nhỏ hơn và được xếp trước. Đây là FIFO tương đối, không phải cam kết thứ tự tuyệt đối trong trường hợp nhiều request đến cùng một mili-giây.

Các dữ liệu Redis có vai trò khác nhau. Hash `waiting-room:entry:<id>` lưu state, user, event, fingerprint hash và timestamp. String `waiting-room:identity:<campaign>:<hash>` giúp chống join trùng. Sorted set `waiting-room:queue:<campaign>` giữ thứ tự chờ. Sorted set `waiting-room:active:<campaign>` giữ các user đang được phép checkout và thời điểm lease hết hạn. Sorted set `waiting-room:recent:<campaign>` dùng để kiểm soát số admission trong cửa sổ thời gian gần đây.

Kết quả join là `202 Accepted`. Điều đó chỉ có nghĩa entry đã được ghi nhận, không có nghĩa user đã được phép mua vé và cũng không có nghĩa vé đã được giữ.

## 4. Vì sao client phải polling?

Sau khi join, waiting-room-service không tự gửi token về browser. Client phải gọi endpoint trạng thái:

```http
GET /api/waiting-room/<entryToken>/status
Authorization: Bearer <user-access-token>
Cache-Control: no-store
```

Khi entry chưa đủ điều kiện, server trả vị trí, số active hiện tại, thời gian chờ ước tính và `retryAfterSeconds`. Frontend phải chờ ít nhất khoảng thời gian này trước lần gọi kế tiếp. Không được dùng vòng lặp gọi liên tục vài trăm mili-giây, vì request status cũng tiêu tốn CPU, connection và Redis command.

Polling được chọn vì đơn giản, dễ scale ngang và không cần giữ hàng trăm nghìn WebSocket connection tại gateway. Mỗi lần polling có thể đi tới bất kỳ waiting-room pod nào, bởi vì trạng thái queue nằm trên Redis dùng chung. Nhược điểm là trong campaign cực lớn, polling có thể tự tạo ra một lượng traffic rất đáng kể. Vì vậy rate limit, backoff, `Retry-After` và giới hạn tần suất phía client là một phần bắt buộc của kiến trúc, không phải tối ưu tùy chọn.

## 5. Admission được quyết định như thế nào?

Mỗi lần status được gọi, waiting-room-service chạy một Lua script atomically trên Redis. Atomic ở đây nghĩa là toàn bộ bước đọc điều kiện và thay đổi queue được Redis thực hiện như một thao tác không bị request khác chen vào giữa.

Script trước tiên dọn các active lease đã hết hạn và admission cũ khỏi cửa sổ rate limit. Sau đó nó kiểm tra entry còn trong queue hay không. Nếu entry không tồn tại, entry đã hết TTL hoặc đã bị expire, server trả lỗi để client join lại.

Nếu entry còn hợp lệ, script kiểm tra ba điều kiện chính. Điều kiện đầu tiên là số người active phải nhỏ hơn `WAITING_ROOM_ACTIVE_CAPACITY`. Điều kiện thứ hai là số admission gần đây phải nhỏ hơn `WAITING_ROOM_ADMISSION_RATE_PER_MINUTE`. Điều kiện thứ ba là rank của entry phải nằm trong vùng được cấp quyền tại thời điểm polling.

Khi cả ba điều kiện đúng, script xóa entry khỏi queue, thêm entry vào active set với thời điểm hết hạn, ghi trạng thái `admitted` vào hash và trả kết quả cho service. Khi điều kiện chưa đúng, script chỉ trả vị trí; nó không thay đổi entry.

Với cấu hình hiện tại, hệ thống cho phép tối đa 200 user active trong một campaign và tối đa 120 admission trong cửa sổ 60 giây. Admission lease có thời hạn 600 giây. Entry chưa được admission có TTL tối đa 3.600 giây.

`120 admission mỗi phút` là một giới hạn theo cửa sổ trượt, không phải bộ lập lịch phát chính xác hai token mỗi giây. Do đó admission có thể xuất hiện thành từng burst nhỏ nếu nhiều client polling gần nhau. Nếu catalog hoặc booking path không chịu được burst, cần thay đổi thuật toán sang token bucket hoặc leaky bucket chi tiết hơn, không chỉ tăng số pod.

## 6. Admission token có ý nghĩa gì?

Khi entry được admission, waiting-room-service tạo một JWT ngắn hạn. Payload chứa entry ID, danh sách event được phép mua, user ID, fingerprint hash, thời điểm phát hành và thời điểm hết hạn. Token được ký bằng secret dùng chung giữa waiting-room-service và API Gateway.

Admission token không phải access token đăng nhập. Nó không cho phép đọc profile, xem booking hoặc gọi mọi API. Nó chỉ chứng minh rằng user này đã được admission cho campaign và có thể tiếp tục tới bước tạo booking.

Gateway verify token offline bằng chữ ký, issuer, audience và expiry. Gateway cũng verify access token đăng nhập rồi so sánh user ID trong hai token. Nhờ vậy user không thể lấy admission token của người khác để gửi cùng access token của mình.

Admission token cũng không phải chữ ký thanh toán. Payment webhook vẫn phải được xác minh bằng chữ ký và transaction reference của VNPay, MoMo hoặc provider tương ứng. Không được dùng waiting-room token để xác thực webhook.

## 7. Request tạo booking được xử lý thế nào?

Sau khi nhận trạng thái `admitted`, frontend gửi request:

```http
POST /api/bookings
Authorization: Bearer <user-access-token>
x-waiting-room-token: <admission-jwt>
Idempotency-Key: <unique-checkout-key>
```

Gateway kiểm tra admission token trước khi proxy sang booking-service. Nếu hợp lệ, gateway truyền `entryId` và danh sách event trong admission qua internal headers để booking-service kiểm tra lại. Gateway chỉ là lớp bảo vệ đầu vào; booking-service vẫn phải tự kiểm tra vì không nên tin tuyệt đối vào header do client gửi.

Booking-service xác minh event thực tế trong payload đặt vé có thuộc event list được admission hay không. Nếu user admission cho concert A nhưng cố gửi ticket của concert B, booking-service phải từ chối và không giữ inventory.

Sau đó booking-service kiểm tra purchase limit, trạng thái event, tier, số lượng, idempotency key và các điều kiện thanh toán. Nếu booking path có bật Mongo slot queue, request sẽ phải lấy một slot trước khi chạy phần xử lý nặng. Nếu queue đang tắt như cấu hình Kubernetes hiện tại, request đi trực tiếp vào business logic nhưng vẫn chịu rate limit và các giới hạn khác.

## 8. Idempotency bảo vệ request retry như thế nào?

Mạng không đáng tin cậy. Client có thể gửi request thành công nhưng không nhận được response vì timeout. Nếu frontend gửi lại request bằng một idempotency key mới, backend có thể hiểu đó là một lần mua mới.

Vì vậy một ý định checkout phải giữ nguyên cùng một `Idempotency-Key` từ lúc gửi lần đầu cho đến khi nhận được kết quả cuối cùng. Booking-service lưu kết quả xử lý theo key. Khi nhận lại cùng key, service trả kết quả cũ thay vì tạo booking hoặc reserve inventory lần hai.

Frontend không được xử lý timeout bằng cách tạo ngay một booking mới. Nó phải gọi API kiểm tra trạng thái booking hoặc payment trước. Đây là điểm quan trọng để tránh duplicate booking và duplicate payment session.

## 9. Inventory được bảo vệ ra sao?

Waiting room chỉ giảm số request đi vào. Nó không khóa vé. Khi booking-service yêu cầu catalog-service reserve, catalog-service thực hiện atomic update với điều kiện số lượng còn lại đủ lớn.

Ví dụ, nếu còn 3 vé và request muốn mua 2 vé, update chỉ thành công nếu điều kiện `availableSeats >= 2` vẫn đúng tại thời điểm MongoDB ghi. Nếu hai request cùng tranh vé cuối cùng, MongoDB chỉ cho một update thành công. Request còn lại nhận lỗi conflict, thường là HTTP `409`.

Sau khi reserve thành công, booking-service tạo booking pending và lưu reservation ID. Nếu payment thất bại, booking hết hạn hoặc transaction lỗi, reservation được release bằng cùng ID. Release phải idempotent để retry hoặc event duplicate không hoàn vé hai lần.

Vì thế, nguyên tắc chống oversell là:

```text
Waiting room giảm áp lực
Rate limit giảm spam
Purchase limit giảm abuse
Atomic reservation chống oversell
Idempotency chống duplicate request
```

Không có một thành phần riêng lẻ nào thay thế được các thành phần còn lại.

## 10. Booking Execution Queue hoạt động ra sao?

Booking execution queue là lớp giới hạn concurrency bên trong booking-service. Khi bật, service tạo một số lượng `QueueSlot` tương ứng với concurrency. Với concurrency bằng 5, chỉ có năm task tạo booking được chạy đồng thời.

Một request sẽ tìm slot có lease hết hạn rồi atomically claim slot bằng token ngẫu nhiên. Sau khi claim thành công, request ghi owner, thời gian nhận và thời gian hết hạn. Trong lúc xử lý, heartbeat định kỳ gia hạn lease. Khi task hoàn tất, service release slot bằng đúng token đã claim.

Nếu một pod chết, heartbeat dừng và lease hết hạn. Pod khác có thể lấy lại slot. Nếu task phát hiện lease đã mất, nó trả lỗi an toàn và yêu cầu client kiểm tra trạng thái booking trước khi retry. Điều này tránh trường hợp task cũ và task mới cùng tưởng rằng mình đang sở hữu một slot.

Trong Kubernetes hiện tại, `BOOKING_QUEUE_ENABLED=false`. Lựa chọn này có chủ ý: waiting room đã điều tiết admission, còn catalog atomic reservation chống oversell. Nếu bật thêm execution queue, cần load test lại vì capacity thực tế lúc đó bị giới hạn bởi cả waiting room, queue slot, database connection pool và catalog write throughput.

## 11. Rate limit, purchase limit và waiting room khác nhau thế nào?

Rate limit trả lời câu hỏi: “Một client hoặc identity được gọi API bao nhiêu lần trong một khoảng thời gian?” Nó áp dụng cho HTTP request và dùng để chống spam.

Purchase limit trả lời câu hỏi: “Một user/device/payment identity được mua bao nhiêu vé của một event?” Nó áp dụng theo nghiệp vụ và không chỉ dựa vào IP.

Waiting room trả lời câu hỏi: “User này đã được phép bước vào vùng checkout chưa?” Nó điều tiết admission theo campaign.

Inventory reservation trả lời câu hỏi: “Tại thời điểm ghi dữ liệu, còn đủ vé để bán không?” Nó là lớp quyết định cuối cùng để chống oversell.

Nếu chỉ có rate limit, bot vẫn có thể xếp hàng hợp lệ. Nếu chỉ có waiting room, một user có thể mua vượt hạn mức. Nếu chỉ có purchase limit, database vẫn có thể bị burst traffic. Nếu chỉ có queue, queue có thể đầy nhưng không bảo vệ đầy đủ khỏi race condition tồn kho.

## 12. Các vấn đề hiện tại cần hiểu đúng

### Admission JWT có thể còn hạn lâu hơn Redis lease

Gateway hiện verify JWT offline và không đọc lại active lease trong Redis. Vì vậy về mặt lý thuyết có một khoảng thời gian token JWT vẫn còn `exp` nhưng active lease trong Redis đã hết. Khi đó gateway có thể chấp nhận request trước khi booking-service hoặc các kiểm tra sau đó từ chối.

Đây là vấn đề đồng bộ giữa token và state store. Cách harden tốt hơn là booking-service consume hoặc verify lease atomically ngay trước khi tạo booking. Một lựa chọn khác là đặt JWT expiry chính xác bằng lease và tuyệt đối không gia hạn lease theo các lần polling.

### Polling có thể tạo tải rất lớn

Nếu có 100.000 client cùng polling mỗi 5 giây, riêng status endpoint có thể nhận khoảng 20.000 request mỗi giây. Vì vậy việc tăng HPA cho waiting-room-service chưa đủ. Redis command rate, gateway connection, network bandwidth và rate limit cũng phải được tính.

Cần buộc frontend tuân thủ `retryAfterSeconds`, dùng backoff khi queue còn xa, không poll khi tab bị background và có thể chuyển sang SSE/WebSocket nếu quy mô thật sự lớn. Cloudflare cache không được cache response status riêng của từng user vì response chứa state cá nhân.

### Admission rate không phải tốc độ phát token đều

Rate hiện tại được tính theo cửa sổ trượt. Nó giới hạn tổng số admission gần đây nhưng không phân phối đều theo từng giây. Nếu workload catalog nhạy với burst, cần dùng token bucket hoặc một admission scheduler riêng.

### Redis một node không bảo đảm HA

Nếu Terraform chỉ tạo một Redis node, mất node có thể làm gián đoạn queue. User có thể mất vị trí, admission state hoặc active lease. Trong production cần managed Redis có replica/failover/Multi-AZ và phải diễn tập failover trước concert.

### Waiting room chưa tự động tạo booking

Được admission chỉ có nghĩa client được phép tiếp tục. Client vẫn phải gửi `POST /api/bookings`. Nếu browser đóng hoặc mobile mất mạng sau admission, lease sẽ hết hạn và capacity được thu hồi. Đây là thiết kế hiện tại, không phải lỗi của Redis.

### Queue không bảo đảm còn vé

User có thể đứng đầu queue nhưng vẫn nhận `409` nếu người khác đã mua hết vé trước khi request reserve chạy. UI phải diễn giải admission là “được vào mua”, không phải “đã giữ được vé”.

## 13. Chính sách xử lý lỗi

`428 WAITING_ROOM_REQUIRED` có nghĩa user chưa được admission. Frontend phải bắt đầu hoặc tiếp tục flow waiting room, không retry liên tục vào booking endpoint.

`403 WAITING_ROOM_TOKEN_INVALID` có nghĩa token sai, hết hạn, khác user hoặc không phủ event được mua. Frontend phải thông báo phiên checkout đã hết và cho phép join lại.

`409 Conflict` thường có nghĩa inventory vừa bị user khác chiếm, ghế không còn hoặc idempotency/payment state xung đột. Frontend nên refresh dữ liệu và không tự tạo booking thứ hai.

`429 Too Many Requests` có nghĩa rate limit hoặc purchase limit bị chạm. Client phải tôn trọng `Retry-After`, còn bot hoặc request tiếp tục spam phải bị Cloudflare/API Gateway chặn tiếp.

`502` và `503` cho biết upstream hoặc dependency tạm thời không sẵn sàng. Với các lỗi này, client phải kiểm tra booking/payment status bằng request an toàn trước khi retry. Không được retry mù các thao tác tạo booking.

## 14. Chính sách cấu hình hiện tại

Các giá trị base đang dùng cho Kubernetes là:

| Biến | Giá trị | Ý nghĩa |
|---|---:|---|
| `WAITING_ROOM_ENABLED` | `true` | Bật admission cho booking |
| `WAITING_ROOM_ACTIVE_CAPACITY` | `200` | Số checkout đồng thời mỗi campaign |
| `WAITING_ROOM_ADMISSION_RATE_PER_MINUTE` | `120` | Admission tối đa trong cửa sổ 60 giây |
| `WAITING_ROOM_ACCESS_TTL_SECONDS` | `600` | Thời gian admission token |
| `WAITING_ROOM_ENTRY_TTL_SECONDS` | `3600` | Thời gian entry có thể tồn tại |
| `BOOKING_QUEUE_ENABLED` | `false` | Tắt execution queue hiện tại |
| `BOOKING_QUEUE_CONCURRENCY` | `5` | Có hiệu lực khi execution queue bật |
| `BOOKING_QUEUE_WAIT_TIMEOUT_MS` | `30000` | Thời gian chờ slot |
| `BOOKING_QUEUE_LEASE_MS` | `300000` | Thời gian lease task |
| `BOOKING_QUEUE_STORE` | `mongo` | Store của execution queue |
| `RATE_LIMIT_STORE` | `mongo` | Store phân tán của rate limit |
| `PURCHASE_LIMIT_MAX_TICKETS_PER_EVENT` | `10` | Giới hạn vé/user/event |

Các giá trị này không nên tăng chỉ vì thấy queue dài. Trước khi tăng active capacity hoặc admission rate, phải đo p95/p99 của booking-service, catalog reservation, MongoDB và payment path. Nếu database chỉ chịu được 50 reserve request mỗi giây, đặt admission rate 120 mỗi phút vẫn có thể an toàn; nhưng nếu tăng lên hàng nghìn mỗi phút mà chưa load test, waiting room chỉ chuyển bottleneck từ Redis sang catalog.

## 15. Điều kiện mở bán một campaign

Trước giờ mở bán, đội vận hành cần xác nhận Redis đang ready, tất cả waiting-room pod dùng cùng endpoint và cùng signing secret, gateway đang trả `428` cho request booking thiếu admission token, và booking-service từ chối admission token không đúng user hoặc event.

Load test phải chứng minh atomic reservation không oversell, idempotency không tạo duplicate booking, payment webhook có thể retry an toàn và Redis failover không làm hệ thống tiếp tục bán vé ngoài kiểm soát. Dashboard phải theo dõi queue depth, active lease, admission rate, status latency, booking conflict rate, booking failure rate, Redis health và catalog reservation latency.

Nếu Redis hoặc catalog không sẵn sàng, hệ thống phải fail-closed đối với booking mới. Không được tắt waiting room để “cho user vào thử”, vì hành động đó loại bỏ lớp bảo vệ lớn nhất trước booking path.

## 16. Kết luận kiến trúc

Kiến trúc hiện tại không coi hàng chờ là nơi xử lý booking. Hàng chờ chỉ làm nhiệm vụ admission control. Nó đưa một lượng request vừa phải vào booking path theo capacity và rate đã đo được. Booking-service vẫn kiểm tra nghiệp vụ, catalog-service vẫn atomic reserve tồn kho, payment-service vẫn xác minh webhook độc lập và outbox vẫn bảo vệ event khi broker hoặc service gặp lỗi.

Đây là cách phân lớp trách nhiệm:

```text
Cloudflare/WAF       lọc bot và traffic xấu
Rate limit           giới hạn tần suất gọi API
Waiting room         giới hạn ai được vào checkout
Booking queue        giới hạn task booking chạy đồng thời nếu bật
Purchase limit       giới hạn số vé theo user/device/event
Atomic reservation   chống oversell
Idempotency          chống duplicate booking/payment
Outbox               bảo vệ event không bị mất
```

Tài liệu liên quan gồm [Waiting Room Architecture](../architecture/waiting-room-architecture.md), [AZ và Token Flows](./AZ_AND_TOKEN_FLOWS.md), [API và Business Flows](./API_AND_FLOWS.md), [`waitingRoomService.js`](../../backend/services/waiting-room/src/waitingRoomService.js), [`waiting-room routes`](../../backend/services/waiting-room/src/routes.js), [API Gateway](../../backend/microservices/api-gateway/server.js) và [`purchaseQueue.js`](../../backend/services/booking/src/services/purchaseQueue.js).

## 17. Vì sao sử dụng round robin và các chính sách này?

### 17.1. Lý do sử dụng round robin ở tầng phân phối request

Round robin là cách phân phối request tương đối đều giữa các pod hoặc instance đang ở trạng thái sẵn sàng. Trong hệ thống TicketStage, client không gọi thẳng vào một pod. Request đi qua Load Balancer và Kubernetes Service, sau đó được chuyển tới một endpoint khỏe. Tùy implementation của AWS Load Balancer và kube-proxy, thuật toán bên dưới có thể không phải round robin tuyệt đối theo từng request, nhưng mục tiêu kiến trúc vẫn là phân tán traffic thay vì cố định vào một pod.

Lý do đầu tiên là tận dụng khả năng scale ngang. Nếu có năm gateway pod mà toàn bộ request vẫn tập trung vào một pod, việc HPA tạo thêm bốn pod không giúp ích nhiều. Khi traffic được phân bổ, mỗi pod nhận một phần tải và hệ thống có thể tăng throughput bằng cách thêm replica.

Lý do thứ hai là loại bỏ điểm lỗi đơn. Nếu một pod bị crash, readiness probe thất bại hoặc node bị mất, Service loại pod đó khỏi endpoint. Request mới được chuyển tới pod khác mà không yêu cầu client biết pod nào đang chạy.

Lý do thứ ba là phù hợp với thiết kế stateless. Gateway và waiting-room-service không lưu vị trí queue hoặc session quan trọng trong memory cục bộ. Trạng thái được lưu trong Redis, MongoDB hoặc được bảo vệ bằng token ký chung. Vì vậy request join có thể vào pod A, request status vào pod B và request booking vào gateway pod C mà vẫn dùng cùng một trạng thái nghiệp vụ.

### 17.2. Vì sao không dùng sticky session?

Sticky session cố gắng đưa một user quay lại cùng pod trong các request liên tiếp. Cách này chỉ có ý nghĩa khi session nằm trong memory của pod. TicketStage không chọn cách đó vì queue và lease nằm trong Redis dùng chung.

Nếu dùng sticky session, một pod có thể nhận quá nhiều user trong khi các pod khác còn rảnh. Khi pod đó bị restart, session local cũng biến mất. Khi HPA scale hoặc khi traffic đi qua nhiều availability zone, việc duy trì affinity làm routing phức tạp hơn và có thể làm giảm khả năng phân phối đều.

Redis đã cung cấp một state store dùng chung, còn admission token có thể được verify ở bất kỳ gateway replica nào. Vì vậy sticky session không tạo thêm giá trị đủ lớn để đánh đổi sự mất cân bằng và độ phức tạp vận hành.

### 17.3. Round robin không quyết định thứ tự mua vé

Round robin chỉ trả lời câu hỏi request được đưa tới pod nào. Nó không trả lời user nào được quyền mua trước. Thứ tự của waiting room được quyết định bởi Redis sorted set và score của entry. Vì vậy user A có thể join qua pod 1, user B join qua pod 2, nhưng nếu Redis ghi nhận A trước thì A vẫn có rank trước B.

Đây là sự tách biệt cần giữ nguyên. Load balancing tối ưu việc phân phối tài nguyên xử lý; FIFO queue tối ưu tính công bằng của admission. Nếu cố dùng pod hoặc load balancer để quyết định thứ tự mua vé, kết quả sẽ không ổn định và phụ thuộc vào network timing.

### 17.4. Vì sao dùng Redis cho waiting room?

Waiting room cần ba đặc điểm: đọc/ghi nhanh, hỗ trợ thứ tự và tự động hết hạn state. Redis sorted set đáp ứng việc xếp hạng entry. Redis TTL dọn entry, identity mapping và lease đã hết hạn. Lua script cho phép kiểm tra capacity rồi chuyển entry từ queue sang active trong một thao tác atomic.

Nếu dùng memory của application pod, mỗi replica sẽ có một queue riêng. Nếu dùng MongoDB cho từng lần polling, database nghiệp vụ sẽ phải chịu nhiều thao tác xếp hạng và lock không cần thiết. Redis phù hợp hơn cho state tạm thời có vòng đời ngắn, trong khi MongoDB vẫn giữ booking, payment và dữ liệu cần bền vững.

### 17.5. Vì sao phải giới hạn active capacity?

`WAITING_ROOM_ACTIVE_CAPACITY` giới hạn số user được phép tiến vào vùng checkout cùng lúc. Giá trị `200` hiện tại không phải giới hạn số người dùng toàn hệ thống. Nó là giới hạn số admission còn active trong một campaign.

Mục đích là bảo vệ các dependency phía sau như booking-service, catalog reservation, MongoDB transaction và payment session. Nếu cho hàng nghìn user cùng checkout, database có thể hết connection hoặc p99 latency tăng mạnh dù Kubernetes vẫn còn CPU.

Capacity phải được chọn dựa trên load test. Cần đo thời gian checkout trung bình, throughput reserve an toàn, MongoDB connection pool và tỷ lệ payment bắt đầu. Không nên đặt capacity bằng tổng số replica hoặc bằng số người đang đứng trong queue.

### 17.6. Vì sao phải có admission rate?

Active capacity chỉ giới hạn số người đang ở trong checkout. Nó không ngăn một burst lớn xuất hiện ngay sau khi nhiều lease cùng hết hạn. Admission rate giải quyết vấn đề đó bằng cách giới hạn tốc độ đưa user mới vào.

Giá trị `120` nghĩa là admission được giới hạn theo cửa sổ gần đây, không phải server phát chính xác hai token ở mọi giây. Nếu catalog chỉ chịu được một tốc độ write nhất định, admission rate phải thấp hơn giới hạn đó để tránh dồn áp lực vào catalog.

Capacity và rate có vai trò khác nhau. Capacity trả lời “có bao nhiêu người được ở trong checkout”, còn rate trả lời “mỗi khoảng thời gian đưa bao nhiêu người mới vào”. Bỏ một trong hai sẽ làm việc điều tiết kém ổn định.

### 17.7. Vì sao admission token có TTL?

Admission token có thời hạn để user bỏ checkout không giữ capacity vô thời hạn. User có thể đóng tab, mất mạng, không thanh toán hoặc nhận token rồi không tiếp tục. Khi lease hết hạn, slot active được thu hồi để người khác có thể vào.

TTL cũng giới hạn hậu quả nếu token bị lộ. Admission token chỉ có quyền hẹp, gắn với user và event, nhưng vẫn cần hết hạn nhanh. Token 10 phút hiện tại là một trade-off giữa thời gian thanh toán đủ dùng và tốc độ tái sử dụng capacity.

### 17.8. Vì sao cần rate limit ngoài waiting room?

Waiting room chủ yếu bảo vệ endpoint tạo booking. Một bot vẫn có thể spam join, status, login, event search hoặc payment session nếu không có rate limit. Những request đó vẫn tiêu tốn connection, CPU và Redis command dù chưa được admission.

Rate limit kiểm soát tần suất gọi API của một identity. Waiting room kiểm soát identity đó có được bước vào checkout hay chưa. Hai chính sách nằm ở hai lớp khác nhau và không thể thay thế lẫn nhau.

### 17.9. Vì sao cần purchase limit?

Rate limit đếm request, còn purchase limit đếm quyền mua. Một user có thể gửi request chậm đủ để không vượt rate limit nhưng vẫn mua quá nhiều vé nếu không có giới hạn nghiệp vụ.

Purchase limit hiện giới hạn số vé trên mỗi user/event trong một khoảng thời gian. Production có thể tăng độ chính xác bằng cách kết hợp user ID, event ID, device fingerprint, payment identity, account age và risk score. Không nên chỉ giới hạn theo IP vì nhiều người dùng hợp lệ có thể chia sẻ một mạng.

### 17.10. Vì sao cần atomic inventory reservation?

Waiting room không giữ vé. Nó chỉ điều tiết request. Nếu còn một vé và hai request cùng đọc số lượng trước khi ghi, một cách xử lý read-then-write thông thường có thể tạo oversell.

Catalog-service phải gộp điều kiện và cập nhật trong một atomic update. Chỉ request thỏa điều kiện `availableSeats >= requestedQuantity` mới được trừ tồn kho. Nếu hai request tranh cùng một vé, database chỉ cho một request thành công; request còn lại nhận conflict.

Vì vậy atomic reservation là lớp bảo vệ tính đúng đắn của dữ liệu. Waiting room là lớp bảo vệ tải. Không được bỏ atomic reservation chỉ vì đã có queue.

### 17.11. Vì sao cần Idempotency-Key?

Request tạo booking có thể thành công ở server nhưng response bị mất trên đường truyền. Nếu client gửi lại bằng một key mới, backend không thể biết đó là retry hay một lần mua mới.

Idempotency-Key tạo một định danh cho cùng một ý định checkout. Khi cùng key được gửi lại, backend trả kết quả đã lưu thay vì tạo booking, payment session hoặc reservation mới. Đây là lý do frontend phải giữ nguyên key khi retry và phải kiểm tra booking status trước khi tạo một ý định mới.

### 17.12. Vì sao booking execution queue hiện tắt?

Booking execution queue là một van điều tiết nội bộ, không phải hàng chờ người dùng. Nó chỉ giới hạn số transaction booking chạy đồng thời. Cấu hình Kubernetes hiện đặt `BOOKING_QUEUE_ENABLED=false` vì waiting room đã kiểm soát admission và catalog atomic reservation đã bảo vệ inventory.

Nếu bật queue với concurrency quá thấp, user đã được admission nhưng vẫn chờ bên trong booking-service. Nếu đặt concurrency quá cao, MongoDB và catalog có thể vẫn quá tải. Vì vậy chỉ bật queue sau khi load test chứng minh booking path cần một lớp backpressure bổ sung.

### 17.13. Vì sao khi Redis lỗi phải fail-closed?

Khi Redis không hoạt động, hệ thống không thể biết active capacity còn bao nhiêu, entry có trong queue hay không và admission lease còn sống hay không. Nếu vẫn cho request booking đi qua, hệ thống đã vô tình bypass cơ chế kiểm soát trong đúng thời điểm nguy hiểm nhất.

Fail-closed nghĩa là tạm từ chối booking mới khi waiting room đang bật nhưng state store không sẵn sàng. Đây là lựa chọn an toàn hơn việc cho mua vé không kiểm soát. Read-only event page có thể tiếp tục hoạt động nếu catalog còn khỏe, nhưng write path phải được bảo vệ.

### 17.14. Vì sao dùng HPA cùng round robin?

Round robin phân phối tải hiện tại; HPA thay đổi số replica. Khi request tăng, load balancer phân phối traffic lên các pod hiện có, metrics tăng và HPA tạo thêm pod. Sau khi pod mới Ready, Kubernetes Service thêm pod vào endpoint để nhận request.

HPA không thể hấp thụ ngay một burst cực lớn vì pod mới cần thời gian khởi động. Waiting room giữ user ở phía trước booking path trong khoảng thời gian đó. Vì vậy ba thành phần có nhiệm vụ riêng: round robin phân phối request, HPA tăng capacity xử lý, waiting room giới hạn số request được phép tiến vào.

### 17.15. Khi nào round robin không còn phù hợp?

Round robin phù hợp khi các pod stateless và chi phí request tương đối giống nhau. Nếu một số request chạy lâu hơn nhiều, least-connections hoặc weighted routing có thể phân phối tốt hơn. Nếu hệ thống chạy multi-region, định tuyến theo latency hoặc geography có thể được thực hiện trước lớp cân bằng trong từng region.

Đối với TicketStage hiện tại, state đã được đưa vào Redis và MongoDB, nên round-robin-style balancing là lựa chọn đơn giản, rẻ và phù hợp. Chỉ nên thay đổi khi metrics cho thấy một nhóm pod nhận request nặng hơn đáng kể hoặc khi kiến trúc chuyển sang multi-region.

## 18. Bản đồ trách nhiệm cuối cùng

```text
Round robin/load balancer  phân phối request giữa các pod
HPA                        thay đổi số lượng pod
Rate limit                 giới hạn tần suất gọi API
Waiting room               giới hạn user được vào checkout
Admission TTL              thu hồi checkout bị bỏ dở
Purchase limit             giới hạn số vé theo nghiệp vụ
Booking execution queue    giới hạn task booking đồng thời nếu bật
Atomic reservation         chống oversell
Idempotency                chống xử lý booking/payment trùng
Outbox                     chống mất domain event
```

Không có một cơ chế nào trong danh sách này thay thế hoàn toàn cơ chế khác. Round robin không thay thế FIFO. FIFO không thay thế inventory lock. HPA không thay thế waiting room. Rate limit không thay thế purchase limit. Việc tách trách nhiệm như vậy giúp hệ thống dễ kiểm thử, dễ đo metrics và dễ thay đổi từng lớp mà không làm sai nghiệp vụ bán vé.
