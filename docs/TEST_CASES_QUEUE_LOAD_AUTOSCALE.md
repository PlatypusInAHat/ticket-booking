# Test Cases: Waiting Room, High Load and Autoscaling

Tài liệu này dùng cho môi trường `dev` hoặc `staging`. Không chạy trên sự kiện thật và không dùng ticket thật. Mỗi lần test phải tạo một fixture riêng bằng `prepareHotSaleLoadTest.js`.

## 1. Tiêu chí chung

Mục tiêu của waiting room là giới hạn số người được phép đi vào luồng checkout tại cùng một thời điểm, không phải thay thế cơ chế chống oversell. Inventory vẫn phải được reserve bằng cập nhật atomic ở catalog-service.

Một bài test chỉ đạt khi không có oversell, không có admission token giả, không có entry trùng cho cùng một identity, inventory cuối bài bằng inventory đầu bài đối với test reserve/release, và không có lỗi 5xx bất thường.

Các chỉ số cần lưu lại gồm request rate, p50/p95/p99 latency, HTTP error rate, queue depth, số entry waiting/admitted/expired, số replica trước và sau tải, CPU/memory pod, số lần restart và số pod Pending.

## 2. Chuẩn bị môi trường

Kiểm tra metrics-server và HPA:

```powershell
kubectl top pods -n ticketstage
kubectl get hpa -n ticketstage
kubectl describe hpa waiting-room-service -n ticketstage
```

Tạo fixture load test riêng:

```powershell
kubectl exec -n ticketstage deploy/auth-service -- `
  env HOT_SALE_FIXTURE_KEY=queue-load-001 HOT_SALE_TICKET_QUANTITY=10000 `
  node /app/scripts/prepareHotSaleLoadTest.js
```

Kết quả phải lưu lại `HOT_SALE_EVENT_ID`, `HOT_SALE_TICKET_ID` và `HOT_SALE_USER_ID`. Không dùng fixture này cho người dùng thật.

## 3. Test waiting room

### WR-001: Người dùng mới vào hàng chờ

Gửi `POST /api/waiting-room/join` với một event hợp lệ, access token hợp lệ và `deviceFingerprint` mới.

**Kỳ vọng:** HTTP `202`, trả về `entryToken`, trạng thái `waiting`, `position` là số nguyên dương và `estimatedWaitSeconds` không âm. Redis phải có entry tương ứng trong sorted set của campaign.

### WR-002: Cùng người dùng resume hàng chờ

Gửi lại request join với cùng `eventIds` và cùng `deviceFingerprint`.

**Kỳ vọng:** không tạo entry thứ hai. API trả lại entry đang `waiting` hoặc `admitted`; queue position không bị nhân đôi.

### WR-003: FIFO theo thời điểm vào hàng

Tạo lần lượt N entry với fingerprint khác nhau, cách nhau ít nhất 50 ms. Poll status của từng entry.

**Kỳ vọng:** thứ tự admission tôn trọng score trong Redis sorted set. Entry vào trước không được đứng sau entry vào sau nếu cùng campaign và cùng chính sách ưu tiên.

### WR-004: Giới hạn admission đồng thời

Đặt capacity admission ở mức nhỏ, ví dụ 2 hoặc 5. Tạo 20 entry rồi poll đồng thời.

**Kỳ vọng:** tại mọi thời điểm số entry `admitted` không vượt capacity. Entry còn lại tiếp tục ở `waiting` và được cấp access token khi có slot.

### WR-005: Access token hợp lệ

Dùng token được cấp để gọi endpoint tạo booking qua gateway.

**Kỳ vọng:** request được đi tiếp; gateway truyền `entryId` và danh sách `eventIds` xuống booking-service.

### WR-006: Access token sai hoặc hết hạn

Thử token bị sửa payload, token của campaign khác và token đã quá TTL.

**Kỳ vọng:** gateway trả `401` hoặc `403`; không tạo booking và không reserve inventory.

### WR-007: Entry hết hạn

Tạo entry, chờ quá `ENTRY_TTL_SECONDS`, sau đó gọi status.

**Kỳ vọng:** trả `404` hoặc trạng thái expired theo contract; entry được dọn khỏi Redis và không được admission lại.

### WR-008: Redis restart/failover

Trong staging, restart Redis hoặc chuyển sang replica/failover có kiểm soát.

**Kỳ vọng:** request mới fail rõ ràng với `503`, không cấp token không đầy đủ, service tự phục hồi sau khi Redis sẵn sàng. Không được tạo hai entry cho cùng identity sau retry.

### WR-009: Bot/spam join

Một fingerprint gửi join liên tục từ cùng IP/user trong thời gian ngắn.

**Kỳ vọng:** rate limit/challenge được áp dụng; không làm tăng số entry hợp lệ vượt chính sách. Các fingerprint khác vẫn có thể join bình thường.

## 4. Test chịu tải và chống oversell

### LOAD-001: Queue join burst

Dùng k6 tạo burst 100, 500 và 1.000 request join trong từng mức riêng biệt. Không chạy đồng thời với production traffic.

**Pass:** HTTP 5xx dưới 1%, không có duplicate entry, p95 join dưới 500 ms ở tải dev đã chọn, Redis không báo timeout.

### LOAD-002: Poll status ổn định

Cho 1.000 entry poll status theo chu kỳ 2-5 giây trong 5 phút.

**Pass:** p95 status dưới 500 ms, không tăng dần memory của waiting-room pod, không có token cấp trùng cho cùng entry.

### LOAD-003: Reserve/release general admission

Chạy fixture riêng với k6:

```powershell
$env:CATALOG_SERVICE_URL='http://127.0.0.1:15102'
$env:INTERNAL_API_KEY='<dev-key>'
$env:HOT_SALE_TICKET_ID='<fixture-ticket-id>'
$env:HOT_SALE_USER_ID='<fixture-user-id>'
$env:HOT_SALE_TARGET_RPS='50'
k6 run backend/load-tests/hot-sale-inventory.js
```

**Pass:** `inventory_reserve_failures < 1%`, HTTP failure `< 1%`, p95 reserve `< 400 ms`, p99 `< 750 ms`, inventory cuối bằng inventory đầu.

### LOAD-004: Cạnh tranh vượt số vé

Tạo fixture chỉ có 100 vé, gửi 1.000 request reserve đồng thời và không release trong pha đầu.

**Pass:** tổng số vé reserve thành công không vượt 100; các request còn lại nhận lỗi hết vé hợp lệ; không có `availableSeats` âm.

### LOAD-005: Retry cùng idempotency key

Gửi lại cùng request booking/reserve ít nhất 5 lần với cùng `Idempotency-Key`.

**Pass:** chỉ có một reservation/booking được tạo; các response sau trả kết quả idempotent, không trừ inventory thêm.

### LOAD-006: Pod restart trong lúc reserve

Trong staging, restart một catalog pod giữa lúc chạy tải.

**Pass:** request có thể retry an toàn, không oversell, không tạo reservation mồ côi quá TTL, các pod còn lại tiếp tục phục vụ.

## 5. Test HPA và khả năng scale

### HPA-001: HPA có metrics

```powershell
kubectl get --raw /apis/metrics.k8s.io/v1beta1/nodes
kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/ticketstage/pods
```

**Pass:** cả hai lệnh trả dữ liệu; nếu lỗi `metrics not available` thì không được kết luận HPA hoạt động.

### HPA-002: Waiting-room scale up

Gửi tải join/poll tăng dần trong 5-10 phút, quan sát:

```powershell
kubectl get hpa waiting-room-service -n ticketstage -w
kubectl get deployment waiting-room-service -n ticketstage -w
kubectl top pods -n ticketstage -l app.kubernetes.io/name=waiting-room-service
```

**Pass:** current replicas tăng trên `minReplicas` khi CPU vượt target 60%; không vượt `maxReplicas=12`; pod mới Ready trước khi traffic được phân phối.

### HPA-003: Booking scale up

Chạy tải booking tăng dần, không dùng traffic thật.

**Pass:** booking-service scale từ min 3 lên khi CPU/memory vượt target; không vượt max 40; không có oversell; error rate vẫn dưới ngưỡng đã định.

### HPA-004: Scale down có ổn định

Dừng tải và theo dõi tối thiểu 10 phút.

**Pass:** replica giảm từ từ sau stabilization window 300 giây, không scale down/up liên tục, PDB không bị vi phạm.

### HPA-005: HPA chạm max replica

Tăng tải vượt khả năng cluster.

**Pass:** replica dừng ở max, hệ thống trả `429/503` có kiểm soát hoặc giữ người dùng ở waiting room; không làm DB/RabbitMQ sập dây chuyền. Cần ghi nhận alert `HPA max replica`.

### HPA-006: Cluster capacity không đủ

Chạy HPA khi node group đã đầy.

**Pass:** phát hiện pod Pending và phát cảnh báo; không coi việc Deployment có desired replicas cao là hệ thống đã scale thành công. Cần kiểm tra:

```powershell
kubectl get pods -n ticketstage | Select-String Pending
kubectl describe pod -n ticketstage <pending-pod>
kubectl get nodes
```

### HPA-007: Service recovery sau scale

Sau khi scale up, kill một pod waiting-room hoặc booking rồi tiếp tục tải.

**Pass:** ReplicaSet tạo pod thay thế, readiness ngăn pod chưa sẵn sàng nhận traffic, queue state vẫn nằm trên Redis và không mất entry.

## 6. Điều kiện nghiệm thu cuối

Không nghiệm thu nếu chỉ thấy số replica tăng. Bài test phải đồng thời chứng minh được queue không mất entry, admission không vượt capacity, inventory không oversell, request có retry an toàn, pod mới Ready, metrics-server có dữ liệu và HPA không bị giới hạn bởi thiếu node.

Kết quả mỗi lần chạy cần lưu: commit SHA, image tag, fixture ID, thời gian, target RPS, HPA min/max, số node, p95/p99, error rate, queue depth, inventory trước/sau và log lỗi chính.
