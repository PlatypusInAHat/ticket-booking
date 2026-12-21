# Kết quả kiểm thử Waiting Room và HPA

Ngày chạy: `2026-12-21`

Môi trường: `dev` trên EKS `dev-eks`, region `ap-southeast-2`
API: `http://k8s-ticketst-ticketst-e54ad57617-482790934.ap-southeast-2.elb.amazonaws.com`

## Tổng kết

Kết quả hiện tại: **Đạt các test chức năng chính của waiting room**.

| Nhóm kiểm thử | Kết quả |
|---|---:|
| Backend unit tests | 25/25 đạt |
| API events smoke test | Đạt, HTTP 200 |
| Join waiting room | Đạt |
| Join lại cùng fingerprint | Đạt, không tạo entry trùng |
| Poll status | Đạt |
| Admission token | Đạt |
| Waiting-room pod readiness | 2/2 Ready |
| Metrics-server cho waiting room | Đạt |
| HPA waiting room | Đang ở minReplicas, hoạt động bình thường |
| K6 hot-sale stress test | Chưa chạy lại sau khi sửa Redis auth |

## Chi tiết kết quả

### Backend unit tests

Lệnh đã chạy:

```powershell
cd D:\ticket\ticket-booking-app\backend
npm test -- --runInBand
```

Kết quả:

```text
Test Suites: 4 passed, 4 total
Tests:       25 passed, 25 total
```

Các nhóm test đã đạt gồm backend logic, check-in projection, catalog contract và waiting-room token.

### Waiting room API

Fixture dùng event mẫu `6b28635916cd4525c0c0aeb7` và user mẫu `user@ticketbooking.com`.

Kết quả smoke test:

```json
{
  "apiEventsStatus": 200,
  "join1Success": true,
  "join2Success": true,
  "sameEntry": true,
  "statusSuccess": true,
  "queueState": "admitted",
  "active": 2,
  "position": 0
}
```

Điều này xác nhận request join có thể tạo entry, join lặp cùng fingerprint được resume đúng entry cũ và status có thể cấp admission token.

### Redis và readiness

Lỗi trước đó là Redis trả `NOAUTH Authentication required`. Đã cập nhật waiting room dùng Redis URL có auth token từ Terraform remote state.

Trạng thái sau sửa:

```text
waiting-room-service: 2/2 Ready
restart: 0
Redis readiness: OK
```

### HPA

Snapshot sau test:

```text
NAME                   TARGETS      MINPODS   MAXPODS   REPLICAS
waiting-room-service   cpu: 10%/60%  2         12        2
```

Metrics-server trả được số liệu:

```text
waiting-room-service pod 1: 4m CPU, 51Mi memory
waiting-room-service pod 2: 8m CPU, 52Mi memory
```

HPA chưa scale lên vì tải hiện tại thấp hơn target 60%; đây là trạng thái đúng.

## Lệnh test lại

### 1. Unit test

```powershell
cd D:\ticket\ticket-booking-app\backend
npm test -- --runInBand
```

### 2. Kiểm tra pod, metrics và HPA

```powershell
kubectl get pods -n ticketstage -l app.kubernetes.io/name=waiting-room-service
kubectl top pods -n ticketstage -l app.kubernetes.io/name=waiting-room-service
kubectl get hpa waiting-room-service -n ticketstage -w
```

### 3. Kiểm tra readiness

```powershell
kubectl port-forward -n ticketstage svc/waiting-room-service 15106:5106
```

Mở terminal khác:

```powershell
curl.exe -i http://127.0.0.1:15106/health/live
curl.exe -i http://127.0.0.1:15106/health/ready
```

`/health/ready` phải trả HTTP `200` và dependency Redis có trạng thái `UP`.

### 4. Test API join/status

Đăng nhập trước:

```powershell
$base='http://k8s-ticketst-ticketst-e54ad57617-482790934.ap-southeast-2.elb.amazonaws.com'
$login=Invoke-RestMethod "$base/api/auth/login" -Method Post -ContentType 'application/json' -Body (@{email='user@ticketbooking.com';password='user12345'}|ConvertTo-Json)
$token=if($login.data.token){$login.data.token}else{$login.data.accessToken}
$headers=@{Authorization="Bearer $token"}
```

Join queue:

```powershell
$body=@{
  eventIds=@('6b28635916cd4525c0c0aeb7')
  deviceFingerprint=('manual-test-'+[Guid]::NewGuid().ToString('N'))
}|ConvertTo-Json

$join=Invoke-RestMethod "$base/api/waiting-room/join" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
$join | ConvertTo-Json -Depth 6
$entryToken=$join.data.entryToken
```

Poll status:

```powershell
Invoke-RestMethod "$base/api/waiting-room/$entryToken/status" -Headers $headers | ConvertTo-Json -Depth 8
```

Kết quả hợp lệ có `success: true` và `data.state` là `waiting` hoặc `admitted`.

## Phần chưa nghiệm thu

Bài stress test k6 50 RPS chưa được chạy lại sau khi sửa Redis authentication. Khi chạy lại cần dùng fixture riêng, không dùng sự kiện thật:

```powershell
$env:CATALOG_SERVICE_URL='http://127.0.0.1:15102'
$env:INTERNAL_API_KEY='<dev-internal-key>'
$env:HOT_SALE_TICKET_ID='<fixture-ticket-id>'
$env:HOT_SALE_USER_ID='<fixture-user-id>'
$env:HOT_SALE_TARGET_RPS='50'
k6 run D:\ticket\ticket-booking-app\backend\load-tests\hot-sale-inventory.js
```

Để nghiệm thu autoscaling đầy đủ, cần chạy tải đủ lâu để CPU vượt target 60%, sau đó xác nhận replica tăng nhưng không vượt `maxReplicas=12`, rồi dừng tải và theo dõi scale down sau stabilization window.

## Kết quả k6 thực tế sau khi sửa Redis

Bài test đã chạy với `HOT_SALE_TARGET_RPS=50` và fixture general-admission riêng.

```text
inventory reserve succeeds:          đạt
inventory reserve returns one item:  đạt
inventory release succeeds:          đạt
inventory_reserve_failures:           0.00% (0/836)
http_req_failed:                      0.00% (0/1675)
iterations completed:                 836
dropped_iterations:                   3363
inventory reserve p95:                24.12s
inventory reserve p99:                vượt ngưỡng 750ms
```

### Đánh giá

Kết quả **đạt tính đúng đắn nhưng không đạt hiệu năng**. Không phát hiện oversell, reserve/release đều thành công và inventory không báo lỗi. Tuy nhiên latency quá cao: p95 khoảng 24 giây so với mục tiêu dưới 400 ms; tải thực tế chỉ đạt khoảng 7,1 iteration/giây thay vì 50 RPS và có 3.363 iteration bị drop.

Không được dùng kết quả này để kết luận hệ thống chịu được 50 RPS. Cần tối ưu và chạy lại trước khi nghiệm thu hot sale.

### Việc cần kiểm tra trước lần chạy tiếp theo

1. Chạy lại qua network nội bộ trong cluster thay vì `kubectl port-forward`, vì port-forward không đại diện cho đường production và có thể tạo bottleneck ở máy local.
2. Kiểm tra latency MongoDB Atlas, connection pool và số lần retry của catalog-service.
3. Kiểm tra contention của các `InventoryBucket` và đảm bảo fixture có đủ bucket phân tán.
4. Theo dõi CPU/memory, MongoDB operation latency và pod replica trong lúc k6 chạy.
5. Chạy baseline ở 5 RPS, sau đó tăng 10, 25, 50 RPS để tìm điểm bắt đầu tăng p95.
