# Nhật ký Triển khai AWS & Kiểm thử Tải (2026-12-27)

- **Ngày thực hiện:** `2026-12-27` (`Asia/Ho_Chi_Minh`)
- **Môi trường:** `dev` — AWS Account `916718108125` (profile `location-app`, gói Free Tier `ACTIVE` đến `2027-06-16`)
- **Region:** `ap-southeast-2` (Sydney)
- **Git Commit SHAs:**
  - `app` (`C:\DA\app`): `e03e219` (nhánh `dev`)
  - `infra` (`C:\DA\infra`): `4e45ac9` (nhánh `dev`, kèm các bản sửa cấu hình local)
- **Backend Image Tag:** `dev-20261227` (`linux/arm64`)
- **Terraform Remote State:** `s3://ticketstage-tfstate-916718108125-ap2` / DynamoDB Lock `ticketstage-terraform-locks-ap2`

---

## 1. Đường dẫn & Tài nguyên Live

| Thành phần | Địa chỉ / ID | Trạng thái |
| --- | --- | --- |
| **Website (CloudFront HTTPS + `/api/*`)** | `https://dlkgour705a3m.cloudfront.net` (`E9MHNELA93ILS`) | `200 OK` (`Deployed`, OAC `E3E94MC1CLQ1ZN`) |
| **API Gateway ALB** | `http://k8s-ticketst-ticketst-e54ad57617-1719048163.ap-southeast-2.elb.amazonaws.com` | `200 OK` (`/health/ready` = `UP`) |
| **VPC** | `vpc-0f9b6ef439dcfb072` (`10.0.0.0/16`, NAT IPs: `52.63.125.82`, `54.66.152.82`) | Active |
| **EKS Cluster** | `dev-eks` (`v1.35.12-eks-8332631`, ARM64 `AL2023_ARM_64_STANDARD`) | `ACTIVE` |
| **ElastiCache Redis** | `dev-ticketstage-redis` (`cache.t4g.small`, 2 nodes Multi-AZ, TLS `6379`) | `available` |
| **Amazon MQ (RabbitMQ)** | `dev-rabbitmq` (`b-6020737c-3f5a-44f8-849a-12006008bbbe`, `mq.m7g.medium`, `3.13.7`, AMQPS `5671`) | `RUNNING` |
| **MongoDB Atlas** | Project `dev-project` (`6b30eae5489ffd9182d93212`), Cluster `dev-cluster` (`M0`, MongoDB `8.0`, `AP_SOUTHEAST_2`) | `IDLE` (Ready) |
| **S3 Frontend Bucket** | `dev-frontend-916718108125` (SSE-S3 `AES256`, CloudFront OAC policy) | Active |
| **ECR Repositories (8)** | `916718108125.dkr.ecr.ap-southeast-2.amazonaws.com/dev/{api-gateway,auth-service,catalog-service,booking-service,checkin-service,notification-service,waiting-room-service,frontend}` | Active |
| **AWS Secrets Manager (5)** | `dev/mongodb/connection-string-*`, `dev/jwt/secret-*`, `dev/rabbitmq/credentials-*`, `dev/redis/connection-url-*`, `dev/monitoring/grafana-admin-*` | Active |
| **Observability (EKS `monitoring`)** | `kube-prometheus-stack`, Grafana, Alertmanager (2), Tempo, OpenTelemetry Collector (2), CloudWatch Dashboard `dev-overview`, 5 Alarms, SNS | `15/15 Running`, `5/5 PVCs Bound` (`ticketstage-gp3`) |

---

## 2. Trạng thái Credit AWS (ghi nhận lúc 17:17 `+07:00`)

- **Gói tài khoản:** `FREE` (`ACTIVE`, hạn đến `2027-06-16`)
- **Credit còn lại:** `$123.74 USD` (`123.740209 USD`)
- **Đã sử dụng trong tháng 12/2026 (ước tính):** `$56.26 USD` (trừ credit hoàn toàn, thực trả `$0`)
- **Nhiệm vụ Free Tier còn có thể nhận thêm tối đa `$60.00 USD`** (`3` hoạt động chưa làm: Amplify, Bedrock playground, Aurora/RDS).

---

## 3. Quá trình Triển khai & Các Lỗi Đã Xử lý

### 3.1 Hạ tầng Terraform 5 tầng (`00` → `04`)
1. **Xác thực AWS & EC2 `AuthFailure`:** Phiên `aws login` cũ từ `2026-12-17` bị EC2 từ chối (`AuthFailure`). Đã chạy lại `aws login --profile location-app --region ap-southeast-2` và cấu hình `credential_process` tự động làm mới token cho Terraform AWS provider v5.100 để tránh lỗi hết hạn 15 phút khi tạo node group / Amazon MQ.
2. **Tầng `01-kubernetes` (EKS Node Groups):**
   - Phát hiện tài khoản Free Tier chỉ cho phép instance `free-tier-eligible=true` (từ chối `t4g.medium`).
   - Giữ kiến trúc **ARM64 (`t4g.small`, 2 vCPU / 2 GB RAM)** khớp CI `linux/arm64` và mở rộng ngang qua [environments/dev/terraform.tfvars](../../infra/aws/terraform/environments/dev/terraform.tfvars):
     - `dev-eks-system-on-demand`: `min=2, desired=2, max=2`
     - `dev-eks-app-spot`: `min=2, desired=4, max=8`
     - `dev-eks-app-critical-on-demand`: `min=2, desired=3, max=6`
   - Đã cập nhật `publicAccessCidrs` của EKS API và apply `StorageClass` `ticketstage-gp3` ([k8s/base/storageclass.yaml](../../infra/k8s/base/storageclass.yaml)).
3. **Tầng `02-data` (Redis + Amazon MQ + MongoDB Atlas):**
   - Untaint cụm ElastiCache Redis `dev-ticketstage-redis` và đồng bộ `enable_redis = true`, `cache.t4g.small`, 2 nodes Multi-AZ (giữ nguyên `0` thay đổi).
   - Sửa `modules/amazon-mq/main.tf`: chỉ truyền 1 subnet khi `deployment_mode = "SINGLE_INSTANCE"`.
   - Sửa `modules/mongodb-atlas/main.tf`: dùng `provider_name = "TENANT"` + `backing_provider_name = "AWS"` cho cluster `M0`, đồng thời whitelist thêm 2 NAT Gateway IPs (`52.63.125.82/32`, `54.66.152.82/32`).
   - Đăng nhập Atlas CLI (`ticketstage-ap2`), tạo Org API key quyền `ORG_OWNER` để Terraform triển khai `dev-project` + `dev-cluster` (`M0`) và `dev-rabbitmq` (`mq.m7g.medium`).
4. **Tầng `03-storage` (ECR + S3/CloudFront + Secrets Manager):**
   - Sửa `modules/ecr/outputs.tf` (`values(aws_ecr_repository.repositories)[0].registry_id` cho map `for_each`).
   - Thêm cờ `enable_waf_logging = false` cho `dev` do SCP chặn `kms:TagResource` tại `us-east-1` (giữ nguyên WAFv2 Web ACL).
   - Hoàn tất tạo 4 app secrets trên AWS Secrets Manager.
5. **Tầng `04-observability` (CloudWatch + Prometheus/Grafana/Tempo/OTel):**
   - Import Helm release `opentelemetry-collector` sẵn có vào Terraform state.
   - Sửa `modules/monitoring/main.tf` (thêm `region` cho CloudWatch Dashboard widgets) và `modules/monitoring/variables.tf` (chuyển Log Metric Filter pattern sang JSON hợp lệ `{ $.status >= 500 && $.status < 600 }` và `{ $.response_time > 1000 }`).

### 3.2 Ứng dụng Backend (EKS) & Frontend (S3/CloudFront)
1. **Build & Push ARM64 Image:** Build 1 image `linux/arm64` từ `backend/Dockerfile` bằng Docker Buildx và push đồng thời lên 7 ECR backend repos với tag `dev-20261227`.
2. **Deploy K8s (`k8s/overlays/dev`):**
   - Tạo `Secret/ticketstage-secrets` đồng bộ từ AWS Secrets Manager.
   - Cấu hình `ALLOW_MOCK_PAYMENT=true`, `TURNSTILE_ENABLED=false`, mở ALB HTTP:80.
   - **Sửa lỗi timeout Redis & RabbitMQ:** Mở ingress từ EKS Cluster SG (`sg-01233d7be189c3c1a`) vào Redis SG (`sg-0555d13f08bdf8ee7`, TCP `6379`) và Amazon MQ SG (`sg-0afd3ee946e19b6be`, TCP `5671-5672`). Sau khi mở, toàn bộ `7/7` services (`15/15` pods) đạt `1/1 Running` (`0 restarts`).
3. **Seed dữ liệu demo:** Chạy `scripts/seedMicroservices.js` trên `auth-service` → `3` users (`admin@ticketbooking.com`, `user@ticketbooking.com`, `staff@ticketbooking.com`), `1` company, `10` events, `10` tickets.
4. **Deploy Frontend & Sửa lỗi CloudFront `403`:**
   - Build Vite với `VITE_API_URL=/api`, `VITE_ALLOW_MOCK_PAYMENT=true`.
   - Thêm origin `eks-api-alb` vào CloudFront (`E9MHNELA93ILS`) cho `/api/*` và `/health/*` (tránh Mixed Content/CORS).
   - Chuyển S3 origin từ legacy OAI sang **CloudFront OAC (`E3E94MC1CLQ1ZN`)** và upload object bằng `--sse AES256` → trang chủ, `/health/ready`, `/api/events` đều trả về **`200 OK`**.

---

## 4. Kết quả Kiểm thử Waiting Room, Chống Oversell & Autoscaling

### 4.1 Fixtures đã tạo riêng cho bài test
- **Fixture A (`queue-load-20261227`):** Event `6b312e387d12b2a5b0cc2e76`, Ticket `6b312e387d12b2a5b0cc2e7e`, Số lượng `10.000` vé
- **Fixture B (`oversell-20261227`):** Event `6b312e40693090ca62c7c73b`, Ticket `6b312e40693090ca62c7c748`, Số lượng `100` vé

### 4.2 Bảng kết quả từng Test Case

| Mã test | Hạng mục | Kết quả | Chi tiết thực đo |
| --- | --- | :---: | --- |
| **`WR-001`** | Join waiting room mới | **PASS** | HTTP `202`, trả `entryToken`, `406.8 ms` *(gồm RTT VN↔Sydney)* |
| **`WR-002`** | Join lặp cùng fingerprint | **PASS** | HTTP `202`, `sameEntryToken = true`, không tạo entry trùng |
| **`WR-005`** | Tạo booking bằng admission token hợp lệ & single-use | **PASS** | Lần 1: HTTP **`201 Created`** (`Booking created successfully`); dùng lại token lần 2: **`409 Conflict`** (`"This waiting-room admission has already been used."`); hủy đơn cleanup: `200 OK` |
| **`WR-006`** | Token bị sửa / giả mạo | **PASS** | HTTP **`403`** (`"Waiting-room access expired or is invalid. Please rejoin the queue."`) |
| **`LOAD-001`** | Queue join burst (`150` fingerprint mới, concurrency `30`) | **PASS** | **`150/150` HTTP `202`**, `0` trùng, **`0%` 5xx**, `66.2 RPS`, `p50: 389.0 ms`, `p95: 868.4 ms`, `p99: 982.4 ms` *(đo qua internet VN↔Sydney)* |
| **`LOAD-002`** | Poll status liên tục (`75.3s`, `60` workers) | **PASS** | **`9.204/9.204` HTTP `200`**, **`0%` lỗi**, **`122.3 RPS`**, `p50: 453.3 ms`, `p95: 827.3 ms`, `p99: 936.2 ms`, RAM pod ổn định `53–67 Mi` |
| **`LOAD-003`** | Reserve + Release (`200` chu kỳ, concurrency `25`, in-cluster) | **PASS** | `200/200` reserve & `200/200` release (`0` lỗi), tồn kho đầu = cuối (**`10.000 → 10.000`**), `34.8 ops/s`, `p50: 880.6 ms`, `p95: 1031.0 ms`, `p99: 1608.3 ms` *(giới hạn IOPS của MongoDB Atlas Free Tier M0)* |
| **`LOAD-004`** | **Cạnh tranh vượt số vé (`400` req đồng thời tranh `100` vé, không release)** | **PASS** | Đúng **`100`** request thành công (`200`), đúng **`300`** request bị từ chối hết vé (`400`), **`0` lỗi 5xx**, `finalAvailableSeats = 0`, **`oversold = false`** |
| **`HPA-001`** | Metrics-server & HPA | **PASS** | `7/7` HPA và toàn bộ pods có số liệu CPU/RAM thật |
| **`HPA-002` / `HPA-005`** | Tự động scale pod & Cluster Autoscaler dưới tải | **PASS** | Xem bảng snapshot bên dưới (`0 Pending`, `0 Restarts`) |

### 4.3 Snapshot HPA & Cluster Autoscaler (Trước vs Ngay Sau Tải)

| Service | Min / Max | Replicas trước tải | Replicas sau tải | CPU / Mem đỉnh ghi nhận |
| --- | :---: | :---: | :---: | --- |
| `waiting-room-service` | `2 / 12` | `2` | **`12` (chạm max)** | `600% / 60%` CPU, `53–67 Mi` RAM |
| `api-gateway` | `2 / 20` | `2` | **`8`** | `232% / 65%` CPU, `53% / 75%` RAM |
| `catalog-service` | `2 / 20` | `2` | **`6`** | `56–68 Mi` RAM |
| `auth-service` | `2 / 12` | `2` | **`4`** | `59–66 Mi` RAM |
| `booking-service` | `3 / 40` | `3` | `3` | `3% / 60%` CPU, `26% / 75%` RAM |
| `checkin-service` | `2 / 12` | `2` | `2` | `8% / 65%` CPU |
| `notification-service` | `2 / 12` | `2` | `2` | `14% / 65%` CPU, `46% / 75%` RAM |

- **Tổng pods namespace `ticketstage`:** tăng tự động từ **`15` → `37` pods** (`37/37` `1/1 Running`, `0 Pending`, `0 Restarts`).
- **Cluster Autoscaler (`dev-eks-app-spot`):** tự động bổ sung **3 node EC2 `t4g.small` Spot** (`ip-10-0-11-58`, `ip-10-0-12-105`, `ip-10-0-12-27`, `Ready` sau ~53–62 giây), nâng tổng cluster lên **10 node `Ready`** (`2 system + 6 app-spot + 2 app-critical`).

---

## 5. Tài khoản Demo & Lệnh Kiểm tra Nhanh

- **Admin:** `admin@ticketbooking.com` / `admin12345`
- **User:** `user@ticketbooking.com` / `user12345`
- **Staff:** `staff@ticketbooking.com` / `staff12345`

```powershell
# Kiểm tra pod, HPA và node
$env:AWS_PROFILE = "location-app"
kubectl get pods,hpa,ingress -n ticketstage
kubectl get nodes -L eks.amazonaws.com/nodegroup

# Mở Grafana cục bộ (mật khẩu admin lấy từ AWS Secrets Manager: dev/monitoring/grafana-admin-*)
kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3000:80
```

---

## 6. Đợt Kiểm thử Tải Cao — High-Load Stress Round 2 (`22:41–22:45 +07:00`)

Chạy **3 luồng tải nặng đồng thời** sau khi cluster đã scale-down ổn định (`HPA-004` xác nhận: `waiting-room 12→2`, `catalog 6→2`, `auth 4→2`, `api-gateway 8→5`).

- **Fixture C mới (`oversell-1000-20261227`):** Event `6b31311f5c41a214cd81a8f3`, Ticket `6b31311f5c41a214cd81a8ff` (`100` vé)
- **Tổng số request xử lý trong đợt 2:** **`129.156` requests** (`0%` lỗi 5xx, **`0` pod restarts**, **`0` pod Pending**)
- **Tổng thông lượng bền vững kết hợp (Public ALB + In-cluster):** **`1.401,2 RPS`**

### 6.1 Kết quả chi tiết từng luồng tải

| Luồng tải | Kịch bản | Tổng req | Thông lượng | Kết quả HTTP | Độ trễ (p50 / p95 / p99) | Trạng thái |
| --- | --- | ---: | ---: | --- | --- | :---: |
| **Public ALB — Join Burst (`LOAD-001`)** | `500` fingerprint mới đồng thời (`concurrency=80`) | `500` | `81.7 RPS` | **`500/500` `202`**, `0` trùng, `0%` 5xx | `833.1 / 2300.1 / 2806.9 ms` *(VN↔Sydney)* | **PASS** |
| **Public ALB — Tải hỗn hợp (`LOAD-002`)** | `200` workers × `90.3s` (80% waiting-room status + 20% `/api/events`) | `34.241` | **`379.0 RPS`** | **`34.241/34.241` `200`**, `0%` 5xx | `259.5 / 1350.0 / 1635.5 ms` *(VN↔Sydney)* | **PASS** |
| **In-cluster Sydney VPC (`api-gateway:5000`)** | `100` workers × `90.3s` (80% waiting-room status + 20% `/api/events`, bỏ RTT internet) | `92.315` | **`1.022,2 RPS`** | **`92.315/92.315` `200`**, `0%` 5xx | **`60.0 / 379.2 / 630.8 ms`** *(p95 < 400 ms)* | **PASS** |
| **Inventory Reserve/Release (`LOAD-003` cao)** | `500` chu kỳ reserve + release (`concurrency=60`) trên Fixture A (`10.000` vé) | `1.000` ops | `42.1 ops/s` | `500/500` reserve & `500/500` release, tồn kho **`10.000 → 10.000`** | `1210.8 / 2009.7 / 2124.2 ms` *(Atlas M0)* | **PASS** |
| **Oversell Contention (`LOAD-004` full spec)** | **`1.000` request đồng thời tranh `100` vé** trên Fixture C (không release) | `1.000` | — (`36.93s`) | Đúng **`100`** `200 OK`, đúng **`900`** `400` hết vé, **`0` lỗi 5xx**, tồn kho cuối = **`0`**, **`oversold = false`** | `31.2s / 36.3s / 36.5s` *(queue contention Atlas M0)* | **PASS** |

### 6.2 Đỉnh HPA & Cluster Autoscaler trong Đợt 2

| Service | Trước đợt 2 | Đỉnh đợt 2 | Max HPA | Ghi chú |
| --- | :---: | :---: | :---: | --- |
| `api-gateway` | `5` | **`16`** | `20` | `213% / 65%` CPU đỉnh |
| `waiting-room-service` | `2` | **`12`** | `12` | Chạm `maxReplicas`, `216% / 60%` CPU |
| `catalog-service` | `2` | **`11`** | `20` | `227% / 65%` CPU đỉnh |
| `auth-service` | `2` | **`3`** | `12` | Ổn định |
| `booking-service` | `3` | `3` | `40` | Ổn định (`32% / 75%` RAM) |
| `checkin-service` | `2` | `2` | `12` | Ổn định |
| `notification-service` | `2` | `2` | `12` | Ổn định |

- **Tổng pods namespace `ticketstage`:** **`49/49` `Running`**, `1 Completed` (`inventory-summary-sync`), **`0 Pending`**, **`0 Restarts`**.
- **Cluster Autoscaler (`dev-eks-app-spot`):** mở thêm node thứ 7 (`ip-10-0-12-143`), nâng tổng cluster lên **11 nodes** (`2 system + 7 app-spot + 2 app-critical`).

### 6.3 Phát hiện điểm nghẽn thực tế (Bottleneck Analysis)
1. **Cô lập tốt nhưng `system-on-demand` (`t4g.small`, 2 GB RAM) quá tải telemetry ở ngưỡng >1.400 RPS:** Cuối đợt tải `1.401 RPS`, cả 2 node `dev-eks-system-on-demand` (chạy đồng thời Prometheus + Grafana + Alertmanager × 2 + Tempo + OTel Collector × 2 + ALB Controller × 2 + Metrics Server × 2) chuyển tạm sang `NotReady` do áp lực RAM/CPU từ lượng trace OTel & metric scrape đột biến, làm HPA tạm hiển thị `<unknown>`. Nhờ cô lập node group (`taint system=true:NoSchedule`), **100% traffic người dùng trên `app-spot` và `app-critical` vẫn đạt `0%` lỗi 5xx**.
   - **Khuyến nghị Production/Staging:** Nâng nhóm `system-on-demand` lên tối thiểu `t4g.medium`/`t4g.large` (4–8 GB RAM) hoặc tăng `system` lên 3–4 nodes, và giảm `OTEL_TRACES_SAMPLER_ARG` xuống `0.05` khi hot-sale.
2. **MongoDB Atlas `M0` (Free Tier):** Đảm bảo chính xác tuyệt đối `0` oversell dưới 1.000 request đồng thời, nhưng giới hạn IOPS/connection khiến độ trễ `LOAD-003`/`LOAD-004` đạt `1–36s`. Với môi trường staging/prod cần nâng lên `M10+` và bật `INVENTORY_BUCKETS_ENABLED=true`.

---

## 7. Tối ưu hóa Truy vấn MongoDB & Redis (`dev-20261227-opt`) & So sánh Trước / Sau

### 7.1 Các tối ưu đã áp dụng (giữ nguyên 100% tính đúng đắn & 27/27 unit tests PASS)
1. **Catalog Inventory (`catalogInventoryService.js`, `InventoryBucket.js`, `InventoryReservation.js`):**
   - Bỏ lượt `singleSeat` trùng lặp khi `remaining === 1` trong `reserveFromBuckets` (cắt **50%** số lệnh ghi MongoDB trên request hết vé).
   - Cache in-process TTL `5s` cho metadata bất biến của ticket bucket-mode (tự invalidate khi update/delete ticket) + projection `{ lean: true }` cho `Ticket.findOne` / `Ticket.findById`.
   - Lưu `bucketAllocations` trên `InventoryReservation` để `releaseFromBuckets` cộng trực tiếp bằng `InventoryBucket.bulkWrite` theo unique index `{ ticket: 1, bucketIndex: 1 }` (**O(1)** thay vì `$expr` full scan + vòng lặp 1 ghế/lần).
   - Bổ sung compound index `{ ticket: 1, bucketIndex: 1, availableSeats: 1 }` trên `InventoryBucket`.
2. **Waiting Room Redis (`waitingRoomService.js`):**
   - Chuyển sang `SCRIPT LOAD` + `EVALSHA` (tự fallback khi `NOSCRIPT`).
   - Gộp toàn bộ `join()` thành **1 Lua script atomic duy nhất** (giảm `4–5 RTT → 1 RTT`).
   - Cache metadata bất biến của `entryToken` trong pod (LRU TTL `60s`) giúp `getStatus()` giảm từ `2 RTT → 1 RTT`.
   - Throttle `ZREMRANGEBYSCORE` trong Lua (chỉ dọn tối đa 1 lần/giây, hoặc dọn ngay khi chạm `CAPACITY`/`ADMISSION_RATE` để không làm trễ admission) → ~99% status poll thành pure read.
3. **Catalog & Booking Read Queries (`eventService.js`, `ticketService.js`, `Ticket.js`, `bookingService.js`, `Booking.js`):**
   - Dùng kỹ thuật `limit + 1` trên trang 1 cho `getEvents`, `getAllTickets`, `getUserBookings` để bỏ hẳn truy vấn `countDocuments` khi kết quả gọn trong 1 trang.
   - Bổ sung compound index `{ event: 1, isActive: 1, status: 1, availableSeats: 1 }` trên `Ticket` khớp `SELLABLE_TICKET_MATCH`; thêm `.lean()` và bỏ `.populate('session')` thừa trong `getTicketById`.
   - Thêm `.lean()` cho `getUserBookings`, `getBookingById`, `expirePendingBookings` và xóa index trùng `{ bookingNumber: 1 }` trên `Booking`.
4. **Hạ tầng / Telemetry:** Hạ `OTEL_TRACES_SAMPLER_ARG` từ `0.2` → `0.05` trong `k8s/overlays/dev/kustomization.yaml` và reboot khôi phục node `system-on-demand`.

### 7.2 Bảng so sánh Trước (`dev-20261227`) vs Sau tối ưu (`dev-20261227-opt`)

| Chỉ số benchmark | Trước (`dev-20261227`) | Sau (`dev-20261227-opt`) | Thay đổi | Tính đúng đắn |
| --- | ---: | ---: | :---: | --- |
| **`LOAD-004` (`1.000` req tranh `100` vé) — Tổng thời gian** | `36.93 s` | **`18.21 s`** | **`-50.7%`** *(nhanh gấp 2x)* | Đúng `100` `200`, `900` `400`, `0` 5xx, `oversold=false` |
| **`LOAD-004` — `p50` latency** | `31,238.9 ms` | **`11,953.2 ms`** | **`-61.7%`** | Tồn kho cuối = `0` |
| **`LOAD-004` — `p95` / `p99` latency** | `36.32s / 36.45s` | **`17.58s / 17.69s`** | **`-51.6% / -51.5%`** | Không âm, không oversell |
| **`LOAD-003` (`500` chu kỳ reserve/release) — `p50`** | `1,210.8 ms` | **`1,065.5 ms`** | **`-12.0%`** | `500/500`, tồn kho `10.000 → 10.000` |
| **`LOAD-001` (`500` join burst qua ALB) — `p50`** | `833.1 ms` | **`692.1 ms`** | **`-16.9%`** | `500/500` `202`, `0` trùng, `0%` 5xx |
| **In-cluster Sydney VPC (`100` workers steady-state) — `p95`** | `379.2 ms` | **`277.1 ms`** | **`-26.9%`** | `27.808/27.808` `200` (`921.2 RPS`, `0%` lỗi) |
| **In-cluster Sydney VPC (`100` workers steady-state) — `p99`** | `630.8 ms` | **`432.7 ms`** | **`-31.4%`** | `0%` lỗi 5xx |

*(Ghi nhận thêm từ đợt cold-start 300 workers đột ngột trên chỉ 2 pod `waiting-room-service`: nên đặt `livenessProbe.timeoutSeconds: 3` và `failureThreshold: 5` hoặc pre-warm `minReplicas` trước giờ mở bán lớn để tránh kubelet kill pod trong 15–30s đầu chờ HPA scale.)*

---

## 8. Thông số Kỹ thuật Chi tiết & Quy trình Thực hiện (Tư liệu viết Tài liệu Đồ án)

### 8.1 Luồng xử lý & Vai trò `api-gateway` trên EKS/EC2

```text
Người dùng (HTTPS)
  └──► Amazon CloudFront (E9MHNELA93ILS + AWS WAFv2)
         ├──► /* (Static SPA) ──► Amazon S3 (dev-frontend-916718108125, SSE-S3 AES256, CloudFront OAC)
         └──► /api/*, /health/* ──► AWS Application Load Balancer (HTTP:80, target-type: ip)
                                      └──► api-gateway (Node.js Pod trên EKS / EC2 Spot)
                                             ├──► waiting-room-service (5106) ──► ElastiCache Redis (TLS 6379)
                                             ├──► auth-service (5101)         ──► MongoDB Atlas (ticket-auth)
                                             ├──► catalog-service (5102)      ──► MongoDB Atlas (ticket-catalog)
                                             ├──► booking-service (5103)      ──► MongoDB Atlas (ticket-booking) + Outbox ──► Amazon MQ (AMQPS 5671)
                                             ├──► checkin-service (5104)      ──► MongoDB Atlas (ticket-checkin projection) ◄── Amazon MQ
                                             └──► notification-service (5105) ──► MongoDB Atlas (ticket-notification) ◄── Amazon MQ
```

- **Vai trò của `api-gateway`:** Cổng vào duy nhất (Single Entry Point) tự viết bằng Node.js/Express ([backend/microservices/api-gateway/server.js](../backend/microservices/api-gateway/server.js)), không dùng dịch vụ managed Amazon API Gateway. Thực hiện 4 chức năng trên **mọi request**:
  1. Reverse proxy & định tuyến `/api/*` tới đúng 6 service nội bộ, chặn hoàn toàn `/internal/*` từ bên ngoài.
  2. Bouncer phòng chờ: xác minh chữ ký JWT/HMAC của `x-waiting-room-token` trước khi cho phép `POST /api/bookings` đi vào `booking-service`.
  3. Xử lý cắt ngang: CORS, nén `gzip` (`compression`), parse JSON, gắn `X-Correlation-Id`.
  4. Thu thập metrics Prometheus (`/metrics`) và distributed tracing OpenTelemetry (`/v1/traces`).
- **Tại sao cần scale `api-gateway` & cách chạy trên EC2:**
  - 100% traffic công khai đi qua `api-gateway` nên đây là nút cổ chai đầu tiên. Node.js chạy đơn luồng và mỗi pod chỉ có giới hạn `500m` CPU (0.5 vCPU), nên khi tải tăng đột biến, HPA phải nhân bản pod (`2 → 16`, tối đa `20`) để tránh nghẽn event loop và lỗi `502/504`.
  - `api-gateway` chạy dạng **Container Pod trên Amazon EKS**, lớp tính toán bên dưới là các máy ảo **EC2 `t4g.small` ARM64 Spot** thuộc node group `dev-eks-app-spot` (1 máy EC2 chạy nhiều pod chung nhau; khi hết CPU/RAM, Cluster Autoscaler tự thuê thêm máy EC2 Spot và tự tắt khi hết tải).

---

### 8.2 Bảng thông số Hạ tầng & Tài nguyên Kubernetes

#### A. Thông số EKS Node Groups (`dev-eks`, Kubernetes `v1.35.12`, AMI `AL2023_ARM_64_STANDARD`)

| Node Group | Instance EC2 | Kiến trúc / vCPU / RAM | Capacity Type | Min / Desired / Max | Label & Taint | Workload đảm nhận |
| --- | --- | --- | --- | :---: | --- | --- |
| `dev-eks-system-on-demand` | `t4g.small` | ARM64 / 2 vCPU / 2 GB | On-Demand | `2 / 2 / 2` | `workload=system-pods`, taint `system=true:NoSchedule` | ALB Controller, Metrics Server, Cluster Autoscaler, EBS CSI, Prometheus, Grafana, Alertmanager, Tempo, OTel |
| `dev-eks-app-spot` | `t4g.small` | ARM64 / 2 vCPU / 2 GB | Spot | `2 / 4 / 8` | `workload=general`, `capacity=spot` | `api-gateway`, `waiting-room`, `catalog`, `auth`, `notification` |
| `dev-eks-app-critical-on-demand` | `t4g.small` | ARM64 / 2 vCPU / 2 GB | On-Demand | `2 / 3 / 6` | `workload=critical`, `capacity=on-demand` | `booking-service`, `checkin-service` (ưu tiên ổn định, không bị thu hồi Spot) |

#### B. Thông số Resource, HPA & PDB của 7 Microservices (`namespace: ticketstage`)

| Service | Port | Node Group (`workload`) | CPU Req / Limit | RAM Req / Limit | HPA Min / Max | HPA Target | PDB `minAvailable` | Lưu trữ riêng |
| --- | ---: | --- | :---: | :---: | :---: | --- | :---: | --- |
| `api-gateway` | `5000` | `general` (Spot) | `100m / 500m` | `128Mi / 512Mi` | `2 / 20` | CPU `65%`, RAM `75%` | `1` | Không có (stateless) |
| `auth-service` | `5101` | `general` (Spot) | `100m / 500m` | `128Mi / 512Mi` | `2 / 12` | CPU `65%` | `1` | MongoDB `ticket-auth` |
| `catalog-service` | `5102` | `general` (Spot) | `100m / 500m` | `128Mi / 512Mi` | `2 / 20` | CPU `65%` | `1` | MongoDB `ticket-catalog` |
| `booking-service` | `5103` | `critical` (On-Demand) | `200m / 1000m` | `256Mi / 768Mi` | `3 / 40` | CPU `60%`, RAM `75%` | `2` | MongoDB `ticket-booking` + Outbox |
| `checkin-service` | `5104` | `critical` (On-Demand) | `100m / 500m` | `128Mi / 512Mi` | `2 / 12` | CPU `65%` | `1` | MongoDB `ticket-checkin` (Projection) |
| `notification-service` | `5105` | `general` (Spot) | `50m / 300m` | `128Mi / 384Mi` | `2 / 12` | CPU `65%`, RAM `75%` | `1` | MongoDB `ticket-notification` |
| `waiting-room-service` | `5106` | `general` (Spot) | `50m / 300m` | `96Mi / 256Mi` | `2 / 12` | CPU `60%` | `1` | ElastiCache Redis |

#### C. Thông số Nghiệp vụ & Hạ tầng Dữ liệu (`dev`)
- **VPC:** `10.0.0.0/16`, 2 Public Subnets (`10.0.1.0/24`, `10.0.2.0/24`), 2 Private Subnets (`10.0.11.0/24`, `10.0.12.0/24`), 2 NAT Gateways (`52.63.125.82`, `54.66.152.82`), NetworkPolicies mặc định `default-deny` (chỉ mở đúng port nội bộ 5000/5101–5106, Redis 6379, MQ 5671, MongoDB 27017, DNS 53, OTel 4318).
- **Waiting Room:** `WAITING_ROOM_ACTIVE_CAPACITY=200`, `WAITING_ROOM_ADMISSION_RATE_PER_MINUTE=120`, `WAITING_ROOM_ACCESS_TTL_SECONDS=600` (10 phút), `WAITING_ROOM_ENTRY_TTL_SECONDS=3600` (60 phút), `BOOKING_HOLD_MINUTES=15`.
- **ElastiCache Redis:** `cache.t4g.small`, Redis `7.1`, 2 nodes Multi-AZ, mã hóa in-transit (TLS `rediss://`) + at-rest + Auth Token.
- **Amazon MQ RabbitMQ:** `mq.m7g.medium`, RabbitMQ `3.13.7`, `SINGLE_INSTANCE`, AMQPS TLS port `5671`, KMS customer-managed key.
- **MongoDB Atlas:** Tier `M0` Free Tier (`AWS` / `AP_SOUTHEAST_2`), MongoDB `8.0`, 5 database tách biệt theo domain (`ticket-auth`, `ticket-catalog`, `ticket-booking`, `ticket-checkin`, `ticket-notification`), whitelist VPC CIDR + 2 NAT Gateway IPs.
- **Observability:** Prometheus (30Gi `ticketstage-gp3`, retention 7d, scrape 30s), Grafana (5Gi), Alertmanager (2 × 5Gi), Tempo (10Gi, retention 24h), OpenTelemetry Collector (2 replicas, sampling `0.05` trên `dev`), CloudWatch Dashboard + 5 Metric Alarms + SNS.

---

### 8.3 Quy trình Thực hiện (Cách làm từng bước)

1. **Bước 1 — Xác thực & Chuẩn bị State Terraform:**
   - Đăng nhập AWS CLI v2 (`aws login --profile location-app --region ap-southeast-2`, account `916718108125`).
   - Do Terraform AWS Provider v5.100 không đọc trực tiếp `login_session`, dùng profile `credential_process = aws configure export-credentials --profile location-app --format process` để tự động làm mới token 15 phút khi chạy các lệnh apply dài.
   - Lưu Terraform remote state trên S3 (`ticketstage-tfstate-916718108125-ap2`) và khóa đồng thời bằng DynamoDB (`ticketstage-terraform-locks-ap2`).
2. **Bước 2 — Triển khai 5 tầng Terraform theo thứ tự phụ thuộc (`00` → `04`):**
   - `00-networking` (VPC, Subnets, NAT, SG) → `01-kubernetes` (EKS + 3 Node Groups ARM64 `t4g.small` Free-Tier + ALB Controller + Metrics Server + Cluster Autoscaler) → `02-data` (giữ Redis, nạp API key `ORG_OWNER` qua `atlas` CLI để tạo MongoDB Atlas M0 + tạo Amazon MQ `SINGLE_INSTANCE` 1 subnet) → `03-storage` (8 ECR repos, S3/CloudFront, 4 app secrets trên Secrets Manager) → `04-observability` (StorageClass `ticketstage-gp3`, CloudWatch Logs/Alarms/Dashboard, kube-prometheus-stack, Tempo, OTel Collector).
3. **Bước 3 — Build & Triển khai Ứng dụng:**
   - Build 1 image `linux/arm64` duy nhất từ `backend/Dockerfile` bằng `docker buildx build --platform linux/arm64 --push` và gắn 7 tag ECR (`dev-20261227` → `dev-20261227-opt`).
   - Đồng bộ `Secret/ticketstage-secrets` từ AWS Secrets Manager vào namespace `ticketstage`, apply Kustomize overlay (`kubectl apply -k infra/k8s/overlays/dev`), mở Security Group từ EKS Cluster SG (`sg-01233d7be189c3c1a`) sang Redis (`6379`) và Amazon MQ (`5671-5672`).
   - Seed dữ liệu mẫu (`node scripts/seedMicroservices.js`), build frontend Vite (`VITE_API_URL=/api`), upload lên S3 với `--sse AES256`, cấu hình CloudFront OAC (`E3E94MC1CLQ1ZN`) và thêm origin ALB cho `/api/*` & `/health/*`.
4. **Bước 4 — Kiểm thử tải & Tối ưu truy vấn theo vòng lặp đo–sửa–đo lại:**
   - Tạo fixture tách biệt (`prepareHotSaleLoadTest.js`) không đụng sự kiện thật.
   - Chạy kiểm thử chức năng (`WR-001..WR-006`), kiểm thử tải public qua AWS ALB + tải nội vùng VPC Sydney (`100–200` workers), kiểm thử chống oversell (`400` rồi `1.000` request đồng thời tranh `100` vé), và theo dõi HPA + Cluster Autoscaler.
   - Rà soát điểm nghẽn truy vấn trên `catalogInventoryService`, `waitingRoomService`, `eventService`, `ticketService`, `bookingService` → sửa code + bổ sung compound index → chạy 27/27 unit tests → build/deploy `dev-20261227-opt` → chạy lại đúng bộ benchmark để đối chiếu trước/sau.

---

### 8.4 Tổng hợp Thông lượng Quy đổi (RPS ↔ Request/phút — RPM)

| Kịch bản đo thực tế trên `dev-eks` | RPS thực đo | Quy đổi **Request / phút (RPM)** | Tỷ lệ lỗi 5xx |
| --- | ---: | ---: | :---: |
| **Tổng đỉnh kết hợp (Public ALB + In-cluster VPC)** | `1.401,2 RPS` | **`~84.072` req / phút** | **`0%`** |
| **In-cluster Sydney VPC (`api-gateway`, 100 workers)** | `921,2 – 1.022,2 RPS` | **`~55.272 – 61.332` req / phút** | **`0%`** |
| **Public ALB từ internet (VN → Sydney, 200 workers)** | `379,0 RPS` | **`~22.740` req / phút** | **`0%`** |
| **Waiting Room Join mới (Public ALB, 80 concurrency)** | `81,7 RPS` | **`~4.902` lượt join / phút** | **`0%`** |
| **Ghi tồn kho — Cạnh tranh đặt vé (`LOAD-004`, bản tối ưu)** | `54,9 RPS` | **`~3.295` lệnh reserve / phút** | **`0%`** *(0 oversell)* |
| **Ghi tồn kho — Reserve + Release (`LOAD-003`)** | `42,1 ops/s` | **`~2.526` ops / phút** | **`0%`** |

---

### 8.5 Đề xuất Nâng cấp cho Môi trường Production (phần Hướng phát triển đồ án)
1. **Nâng cấp Node Group `system-on-demand`:** Dùng tối thiểu `t4g.medium` hoặc `t4g.large` (4–8 GB RAM) để chạy Prometheus/Tempo/OTel ổn định ở tải >1.400 RPS mà không bị áp lực RAM.
2. **Tinh chỉnh Probe & Pre-warm cho Hot-Sale:** Tăng `waiting-room-service` `livenessProbe.timeoutSeconds` từ mặc định `1s` lên `3–5s` (`failureThreshold: 5`), và pre-warm `minReplicas` (ví dụ `6–8`) trước giờ mở bán lớn để tránh cold-start 15–30s đầu khi traffic dựng đứng.
3. **Nâng cấp MongoDB Atlas lên `M10+` & VPC Peering/PrivateLink:** Bỏ trần IOPS của `M0` Free Tier, tăng tốc độ ghi tồn kho lên nhiều lần và giữ toàn bộ traffic DB đi trong mạng nội bộ AWS.
4. **HTTPS Custom Domain + Cloudflare WAF/Rate Limiting:** Gắn domain thật + chứng chỉ ACM trên ALB & CloudFront, bật Cloudflare Proxy + Bot Management làm lớp phòng thủ biên trước CloudFront.


---

## 9. Đợt Triển khai & Kiểm thử Toàn diện với MongoDB 8.0 Tự dựng trên EC2 (`2026-12-28`, `dev-20261228-ec2`)

### 9.1 Thay đổi kiến trúc & hạ tầng ở Giai đoạn 3
- **Chuyển CSDL từ MongoDB Atlas `M0` sang Tự dựng MongoDB `8.0.40` trên EC2 Private Subnet (`mongodb_mode = "ec2"`):**
  - Instance: **`m7i-flex.large`** (`x86_64`, `2 vCPU`, `8 GB RAM` — Free Tier eligible), Private IP `10.0.11.20:27017` (độ trễ nội bộ VPC `< 1 ms`, bỏ hoàn toàn phí NAT Data cho DB).
  - Lưu trữ: Ổ dữ liệu **EBS `gp3` 30 GiB (`3.000 IOPS`, `125 MB/s`)**, format XFS, cấu hình **Single-Node Replica Set `rs0`** (hỗ trợ Transaction), xác thực `SCRAM-SHA-256` + `keyFile`, WiredTiger cache `3 GB`, quản trị qua AWS SSM (không public IP, không SSH port 22).
- **Đường dẫn mới:** CloudFront `https://d1xgr1ddo729i0.cloudfront.net` (`E28XBOMK2FAG2S`, OAC `E5NWMZ12UI3BF`), ALB `k8s-ticketst-ticketst-e54ad57617-1589071504.ap-southeast-2.elb.amazonaws.com`.
- **Phát hiện & khắc phục 2 lỗi cấu hình thực tế qua bộ kiểm thử End-to-End:**
  1. Bổ sung 4 khóa secret nội bộ (`INTERNAL_API_KEY`, `SECRET_HASH_KEY`, `DEVICE_FINGERPRINT_SECRET`, `PASSWORD_PEPPER`) và biến **`EVENT_BROKER_URL`** (`amqps://...:5671`) vào `Secret/ticketstage-secrets` để kích hoạt hoàn toàn luồng **Outbox → Amazon MQ RabbitMQ → `checkin-service` / `catalog-service`**.
  2. Sửa `modules/amazon-mq/main.tf` (bỏ `base64encode` thừa ở `aws_mq_configuration`) và `modules/amazon-mq/outputs.tf` (trả đúng endpoint `amqps://...:5671`).

### 9.2 Kết quả Bộ Kiểm thử Chức năng & Bảo mật Toàn diện (`23/23 PASS — 100%`)

| Nhóm | Mã test | Kịch bản kiểm thử | Kết quả | Chi tiết thực đo |
| --- | --- | --- | :---: | --- |
| **Edge / Gateway** | `CF-001` | CloudFront HTTPS SPA (`GET /`) | **PASS** | `HTTP 200`, `677 ms` |
| **Edge / Gateway** | `GW-001` | Health Readiness (`/health/ready`) | **PASS** | `HTTP 200`, `status=UP`, `332 ms` |
| **Edge / Gateway** | `GW-002` | Chặn endpoint nội bộ `/internal/*` từ ngoài | **PASS** | `HTTP 404` |
| **Auth & RBAC** | `AUTH-001` | Đăng ký tài khoản mới (`POST /api/auth/register`) | **PASS** | `HTTP 201` |
| **Auth & RBAC** | `AUTH-002` | Chặn đăng ký trùng email | **PASS** | `HTTP 409` |
| **Auth & RBAC** | `AUTH-003` | Chặn đăng nhập sai mật khẩu | **PASS** | `HTTP 401` |
| **Auth & RBAC** | `AUTH-004` | Đăng nhập hợp lệ 3 vai trò (`user` / `staff` / `admin`) | **PASS** | `200 / 200 / 200` |
| **Auth & RBAC** | `AUTH-005` | Chặn truy cập route bảo vệ khi thiếu JWT | **PASS** | `HTTP 401` |
| **Auth & RBAC** | `AUTH-006` | Phân quyền RBAC (`user` vào endpoint `admin` bị chặn) | **PASS** | `user=403`, `admin=200` |
| **Catalog** | `CAT-001` | Danh sách sự kiện, chi tiết sự kiện & vé qua CloudFront | **PASS** | `HTTP 200`, `10` events |
| **Catalog** | `CAT-002` | Từ chối sạch Event ID không hợp lệ | **PASS** | `HTTP 404` |
| **Waiting Room** | `WR-001` | Join phòng chờ với fingerprint mới | **PASS** | `HTTP 202`, `159 ms` |
| **Waiting Room** | `WR-002` | Join lặp cùng fingerprint (idempotent) | **PASS** | `HTTP 202`, `sameEntryToken=true` |
| **Waiting Room** | `WR-003` | Poll trạng thái → cấp `accessToken` (`admitted`) | **PASS** | `HTTP 200`, `142 ms` |
| **Waiting Room** | `WR-004` | Chặn đặt vé khi thiếu `x-waiting-room-token` | **PASS** | `HTTP 428 Precondition Required` |
| **Waiting Room** | `WR-006` | Chặn đặt vé khi token phòng chờ bị giả mạo | **PASS** | `HTTP 403 Forbidden` |
| **Waiting Room** | `WR-005` | Đặt vé hợp lệ (`201`) + chặn tái sử dụng token (`409`) | **PASS** | `create=201 (340 ms)`, `replay=409` |
| **Payment & Booking** | `PAY-001` | Tạo phiên thanh toán mock (`201`) → xử lý (`200`) → tra cứu (`200`) | **PASS** | `proc=200 (194 ms)` |
| **Payment & Booking** | `BOOK-001` | Danh sách & chi tiết đơn đã xác nhận kèm `passCode` | **PASS** | `bookingStatus=confirmed`, sinh pass QR thành công |
| **RabbitMQ & Check-in** | `CHK-001` | Outbox → Amazon MQ đồng bộ sang `checkin-service`, xác thực vé | **PASS** | `HTTP 200`, `valid=true` (`Ticket is valid.`) |
| **RabbitMQ & Check-in** | `CHK-002` | Staff quét check-in (`200`) + chặn quét vé trùng (`409`) + thống kê (`200`) | **PASS** | `scan1=200`, `dupScan=409`, `stats=200` |
| **RabbitMQ & Inventory** | `BOOK-002` | Hủy đơn `pending` → Outbox hoàn tồn kho tự động về `catalog-service` | **PASS** | `availableSeats: 116 → 115 → 116` |
| **Notification** | `NOTIF-001` | Đọc & cập nhật tùy chọn thông báo (`GET/PUT /api/notifications/preferences`) | **PASS** | `GET=200`, `PUT=200` |

### 9.3 Kết quả Kiểm thử Tải Cao (`67.000` Requests Tổng, **`0` Lỗi 5xx**, **`0` Oversell**)

| Kịch bản Load Test (MongoDB 8.0 EC2 `m7i-flex.large`) | Tổng req | Thông lượng (RPS / RPM) | Kết quả HTTP | Độ trễ (`p50 / p95 / p99`) | Ghi chú |
| --- | ---: | ---: | --- | --- | --- |
| **`LOAD-001` (Join Burst qua Public ALB)** | `1.000` | **`104,8 RPS`** (`~6.290`/phút) | **`1.000/1.000` `202`**, `0` trùng, **`0` 5xx** | `522,0 / 971,3 / 1.501,0 ms` | VN → Sydney (`c=60`, `9,54s`) |
| **`LOAD-002B` (Public ALB hỗn hợp 75% WR + 25% Events)** | `12.000` | **`392,1 RPS`** (`~23.525`/phút) | **`12.000/12.000` `200`**, **`0` 5xx** | **`191,9 / 539,0 / 829,5 ms`** | VN → Sydney (`100` workers, `30,61s`) |
| **`LOAD-002A` (In-Cluster VPC 65% WR + 35% Catalog)** | **`50.000`** | **`431,7 RPS`** (`~25.903`/phút) | `48.427` `200`, `1.561` `404` *(hết hạn TTL 10p của token WR cũ)*, **`0` 5xx**, `12` `NET_ERR` (`0,024%`) | Tổng: `35,7 / 939,9 / 1.282,4 ms`<br>**Catalog MongoDB EC2 (`17.500` req): `19,1 / 84,1 / 165,9 ms`** | `120` workers (`112,17s`); chạm trần HPA cả 3 service (`20/20`, `20/20`, `12/12`) & `8/8` node Spot (**12 nodes `Ready`**), `system` giữ nguyên `Ready` |
| **`LOAD-003` (500 chu kỳ Reserve + Release, `c=60`)** | `1.000` ops | **`206,1 ops/s`** (`~12.366`/phút) | `500/500` reserve & release, tồn kho **`10.000 → 10.000`** | **`274,8 / 652,9 / 829,5 ms`** | **Nhanh gấp `4,90x`** so với Atlas `M0` (`42,1 ops/s`) |
| **`LOAD-004` (1.000 req đồng thời tranh 100 vé)** | `1.000` | **`197,2 RPS`** (`~11.834`/phút) | **`100` `200` / `900` `400` / `0` `5xx`**, **`oversold=false`** | **`2.611,4 / 4.192,5 / 4.449,8 ms`** | Tổng thời gian **`5,07s`** — **nhanh gấp `7,28x`** bản gốc (`36,93s`) & **`3,59x`** M0 tối ưu (`18,21s`) |
| **`LOAD-004 EXTREME` (2.000 req đồng thời tranh 100 vé)** | **`2.000`** | **`117,5 RPS`** (`~7.052`/phút) | **`100` `200` / `1.900` `400` / `0` `5xx`**, **`oversold=false`** | `9.739,5 / 14.787,6 / 15.330,0 ms` | Tổng thời gian **`17,02s`** — gấp đôi tải mà vẫn nhanh hơn Atlas `M0` chạy `1.000` req (`18,21s`) |
| **TỔNG CỘNG ĐỢT TEST `2026-12-28`** | **`67.000` reqs** | — | **`0` lỗi HTTP `5xx`, `0` bán lố vé (`oversold=false`)** | — | **100% ổn định, cả 2 node `system-on-demand` vẫn `Ready`** |


### 9.4 Bảng so sánh Hiệu năng 3 Giai đoạn (Atlas `M0` gốc → Atlas `M0` tối ưu → MongoDB 8.0 EC2)

| Chỉ số Benchmark | GĐ 1: Atlas `M0` gốc (`dev-20261227`) | GĐ 2: Atlas `M0` + Tối ưu truy vấn (`-opt`) | **GĐ 3: MongoDB 8.0 EC2 `m7i-flex.large` (`-ec2`)** | Cải thiện (GĐ 3 vs GĐ 1 / GĐ 2) |
| --- | ---: | ---: | ---: | :---: |
| **`LOAD-004` (`1.000` req tranh `100` vé) — Tổng thời gian** | `36,93 s` | `18,21 s` | **`5,07 s`** | **Nhanh `7,28x` (`-86,3%`)** / **`3,59x` (`-72,2%`)** |
| **`LOAD-004` — Tốc độ xử lý tranh chấp (RPS / RPM)** | `27,1 RPS` (`~1.625`/phút) | `54,9 RPS` (`~3.295`/phút) | **`197,2 RPS` (`~11.834`/phút)** | **Gấp `7,28x`** |
| **`LOAD-004` — `p50` latency** | `31.238,9 ms` | `11.953,2 ms` | **`2.611,4 ms`** | **`-91,6%`** / **`-78,2%`** |
| **`LOAD-004` — `p95` latency** | `36.320,0 ms` | `17.580,0 ms` | **`4.192,5 ms`** | **`-88,5%`** / **`-76,2%`** |
| **`LOAD-004` — `p99` latency** | `36.450,0 ms` | `17.690,0 ms` | **`4.449,8 ms`** | **`-87,8%`** / **`-74,8%`** |
| **`LOAD-003` (`500` chu kỳ reserve+release, `c=60`) — Thông lượng** | `42,1 ops/s` (`~2.526`/phút) | — | **`206,1 ops/s` (`~12.366`/phút)** | **Nhanh `4,90x`** |
| **`LOAD-003` — `p50` reserve latency** | `1.210,8 ms` | `1.065,5 ms` | **`274,8 ms`** | **`-77,3%`** / **`-74,2%`** |
| **`LOAD-003` — `p95` / `p99` reserve latency** | `2.009,7 / 2.124,2 ms` | — | **`652,9 / 829,5 ms`** | **`-67,5%` / `-61,0%`** |
| **Public ALB hỗn hợp (`VN → Sydney`) — `p95`** | `1.350,0 ms` *(200 workers)* | — | **`539,0 ms`** *(100 workers, `392,1 RPS`)* | Giảm mạnh độ trễ người dùng cuối |

### 9.5 Tổng hợp Tốc độ Phản hồi (Người dùng cuối VN → Sydney vs Nội vùng VPC Sydney)

#### A. Trải nghiệm người dùng thực tế từ Việt Nam *(đã bao gồm ~140–160 ms độ trễ cáp biển VN ↔ Sydney)*
| Thao tác nghiệp vụ | Thời gian phản hồi thực đo | Đánh giá |
| --- | ---: | --- |
| **Vào phòng chờ (`Join`) & Poll trạng thái** | **`142 – 159 ms`** *(dưới tải `12.000` req: `p50 = 191,9 ms`, `p95 = 539,0 ms`)* | Rất nhanh *(sát độ trễ mạng vật lý)* |
| **Xem danh sách sự kiện / vé (`/api/events`, `/api/tickets`)** | **`239 – 251 ms`** | Mượt tức thì |
| **Thanh toán mock (`/api/payment/process`)** | **`194 ms`** | Rất nhanh |
| **Đặt vé trọn gói (`POST /api/bookings` — giữ ghế + Outbox)** | **`240 – 340 ms`** *(qua CloudFront lần đầu `516 ms`)* | Mượt, dưới 0,5 giây |
| **Hủy đơn hoàn vé (`PUT /api/bookings/:id/cancel`)** | **`264 ms`** | Nhanh |
| **Đăng nhập / Đăng ký (`bcrypt` + `PASSWORD_PEPPER`)** | **`1.200 – 1.392 ms`** | Chuẩn bảo mật chống brute-force |

#### B. Tốc độ xử lý thuần bên trong hệ thống *(Nội vùng VPC Sydney — không gồm RTT cáp biển)*
| Tác vụ bên trong cụm EKS (`dev-eks`) | `p50` | `p95` | `p99` | Ghi chú |
| --- | ---: | ---: | ---: | --- |
| **Đọc Catalog trên MongoDB 8.0 EC2 (`17.500` reqs trong đợt 50k)** | **`19,1 ms`** | **`84,1 ms`** | **`165,9 ms`** | Dưới `20 ms` trung vị, dưới `85 ms` ở `p95` |
| **Tổng hỗn hợp `50.000` reqs (`65%` WR + `35%` Catalog)** | **`35,7 ms`** | `939,9 ms` | `1.282,4 ms` | `p95` tăng ở cuối đợt do `waiting-room` chạm trần `12/12` pod (`268%` CPU) |
| **Ghi tồn kho Reserve + Release (`LOAD-003`, `c=60`)** | **`274,8 ms`** | **`652,9 ms`** | **`829,5 ms`** | `206,1 ops/s`, tồn kho khớp `10.000 → 10.000` |
| **Tranh chấp ghi `1.000` req tranh `100` vé (`LOAD-004`)** | **`2.611,4 ms`** | **`4.192,5 ms`** | **`4.449,8 ms`** | Xong trong `5,07s`, `0` oversell |

### 9.6 Snapshot Autoscaling (HPA & Cluster Autoscaler) tại đỉnh đợt `50.000+` Requests
- **HPA chạm trần tối đa ở cả 3 tầng nóng:**
  - `api-gateway`: `2 → 20/20` pods (`cpu: 122% / 65%`, `mem: 43% / 75%`)
  - `catalog-service`: `2 → 20/20` pods (`cpu: 126% / 65%`)
  - `waiting-room-service`: `2 → 12/12` pods (`cpu: 268% / 60%`)
  - Các service còn lại ổn định ở mức nền (`booking`: `3/40`, `auth`: `2/12`, `checkin`: `2/12`, `notification`: `2/12`).
- **Cluster Autoscaler:** Mở rộng nhóm `dev-eks-app-spot` lên trọn **`8/8` nodes** → tổng cụm đạt **`12/12` nodes `Ready`** (`2 system + 8 app-spot + 2 app-critical`).
- **Độ ổn định Observability:** Nhờ hạ `OTEL_TRACES_SAMPLER_ARG=0.05`, cả **2 node `system-on-demand`** và **`15/15` pod `monitoring`** giữ nguyên trạng thái **`Ready` / `Running`** suốt đợt test `67.000` requests (khắc phục hoàn toàn điểm nghẽn `NotReady` của ngày `2026-12-27`).


---

## 10. Phương pháp & Cách thức Thực hiện Kiểm thử (Test Methodology cho Tài liệu Đồ án)

Để đảm bảo số liệu kiểm thử khách quan, không gây nhiễu dữ liệu người dùng thật và phản ánh đúng cả **trải nghiệm người dùng cuối** lẫn **năng lực xử lý thuần của hệ thống**, toàn bộ quá trình kiểm thử được chia thành **4 lớp** theo trình tự từ đơn vị đến chịu tải cực hạn:

### 10.1 Chuẩn bị dữ liệu cô lập (Isolated Test Fixtures)
- Không chạy kiểm thử tải lên 10 sự kiện demo thật. Dùng script `backend/scripts/prepareHotSaleLoadTest.js` tạo các bộ dữ liệu riêng biệt có slug tách biệt (`HOT_SALE_FIXTURE_KEY`):
  - **Fixture Tồn kho lớn (`10.000` vé):** Dùng cho bài kiểm thử vào hàng chờ (`LOAD-001`), tải hỗn hợp (`LOAD-002`) và giữ/nhả vé lặp lại (`LOAD-003`).
  - **Fixture Chống Oversell (`100` vé):** Dùng riêng cho bài kiểm thử tranh chấp cực hạn (`LOAD-004`: `400`, `1.000` và `2.000` request đồng thời tranh đúng `100` vé, không hoàn lại) để kiểm chứng tuyệt đối `reservedSucceeded == 100` và `finalAvailableSeats == 0`.
- Mỗi lần đo chạy trên một fixture mới để đảm bảo trạng thái tồn kho ban đầu hoàn toàn sạch.

### 10.2 Lớp 1 — Kiểm thử Đơn vị (Unit Tests — Jest)
- Chạy cục bộ ngay sau mỗi lần tối ưu truy vấn (`npx jest` trên bộ test của `catalog`, `booking`, `waiting-room`).
- Kết quả: **`27/27` test cases PASS**, đảm bảo các tối ưu (`EVALSHA`, Lua atomic, `bucketAllocations` `bulkWrite`, `limit + 1`) không làm sai lệch logic nghiệp vụ trước khi build Docker image.

### 10.3 Lớp 2 — Kiểm thử Chức năng & Bảo mật End-to-End (`23/23` Test Cases)
- Viết bộ script kiểm thử tự động bằng Node.js `fetch` gọi trực tiếp vào hệ thống thật qua **CloudFront HTTPS** và **AWS ALB**, kiểm tra toàn bộ vòng đời nghiệp vụ của 7 microservices:
  1. **Edge & Network Security (`CF-001`, `GW-001`, `GW-002`):** Kiểm tra tải SPA từ S3/CloudFront OAC, `/health/ready`, và xác minh mọi đường dẫn `/internal/*` bị chặn ở `api-gateway` (cùng Zero-Trust NetworkPolicy trong K8s).
  2. **Auth & RBAC (`AUTH-001..006`):** Đăng ký tài khoản mới, chặn trùng email (`409`), chặn sai mật khẩu (`401`), đăng nhập đủ 3 vai trò (`user`, `staff`, `admin`), chặn thiếu JWT (`401`) và kiểm tra phân quyền (`user` bị `403`, `admin` được `200`).
  3. **Waiting Room & Chống gian lận (`WR-001..006`):** Tạo lượt xếp hàng mới (`202`), kiểm tra idempotency khi gửi trùng `deviceFingerprint`, poll lấy `accessToken`, kiểm tra chặn đặt vé khi thiếu token (`428`), chặn token bị sửa chữ ký (`403`), và chứng minh **single-use token** (gọi đặt vé lần 1 `201`, gọi lại cùng token lần 2 bị `409 Conflict`).
  4. **Thanh toán, Outbox, RabbitMQ & Check-in (`PAY-001`, `BOOK-001..002`, `CHK-001..002`, `NOTIF-001`):** Tạo phiên thanh toán mock → xử lý thanh toán → xác nhận đơn sinh mã QR `passCode` → chờ **Outbox Publisher** đẩy sự kiện qua **Amazon MQ RabbitMQ (AMQPS TLS 5671)** sang `checkin-service` → staff xác thực & quét vé (`200`), quét lại vé đó lần 2 bị chặn (`409`) → hủy một đơn `pending` khác và kiểm chứng tồn kho tự động cộng trả đúng `116 → 115 → 116` qua RabbitMQ.

### 10.4 Lớp 3 — Kiểm thử Tải & Chịu lỗi (Load & Stress Testing — `67.000` Requests)
Áp dụng **2 điểm đặt máy phát tải (Load Generators)** để tách bạch độ trễ mạng Internet với hiệu năng thật của server:
1. **Phát tải từ máy người dùng tại Việt Nam → AWS Sydney (Public ALB):**
   - `LOAD-001` (Join Burst): `60` worker đồng thời gửi `1.000` yêu cầu `POST /api/waiting-room/join` với `1.000` `deviceFingerprint` khác nhau → kiểm tra `1.000/1.000` HTTP `202`, `0` token trùng lặp.
   - `LOAD-002B` (Tải hỗn hợp Public): `100` worker gửi `12.000` request (`75%` poll Waiting Room + `25%` đọc `/api/events`) qua AWS ALB để đo trải nghiệm thực tế của người dùng Việt Nam.
2. **Phát tải từ bên trong cụm EKS tại vùng Sydney (In-Cluster VPC — loại bỏ ~150 ms RTT cáp biển):**
   - `LOAD-002A` (`50.000` request hỗn hợp): Khởi chạy một pod phát tải độc lập (`node:20-alpine` ở namespace `default`, không bị giới hạn CPU của app pod) với `120` worker gọi thẳng vào `http://api-gateway.ticketstage.svc.cluster.local:5000` theo tỉ lệ `65%` Waiting Room status (Redis) + `25%` `/api/events` + `10%` `/api/tickets` (MongoDB 8.0 EC2).
   - Đo riêng từng phân vị độ trễ **`p50`, `p95`, `p99`** (sắp xếp mảng thời gian phản hồi thực đo của từng request bằng `performance.now()`) cho toàn bộ tải, cho riêng Redis Waiting Room và cho riêng MongoDB 8.0 EC2.
3. **Kiểm thử Ghi Tồn kho & Chống Bán lố vé (`LOAD-003` & `LOAD-004`):**
   - Chạy từ bên trong `booking-service` pod gọi trực tiếp vào `http://catalog-service:5102/internal/catalog/tickets/reserve` và `/release` (kèm `x-internal-api-key`) để ép thẳng áp lực ghi vào MongoDB mà không bị Waiting Room cản lại:
     - `LOAD-003`: `60` worker chạy `500` chu kỳ **giữ vé rồi nhả vé ngay** (`1.000` lệnh ghi) → kiểm tra `finalAvailable == initialAvailable` (`10.000 → 10.000`).
     - `LOAD-004`: Bắn đồng thời bằng `Promise.all` **`1.000` request** (và bài cực hạn **`2.000` request**) cùng tranh **đúng `100` vé** trên cùng 1 loại vé, **không release** → kiểm chứng tuyệt đối: đúng `100` HTTP `200`, đúng `900` (hoặc `1.900`) HTTP `400`, `0` HTTP `5xx`, tồn kho cuối `= 0`, `oversold = false`.

### 10.5 Lớp 4 — Quan sát Autoscaling & Phản hồi Hạ tầng (Observability & Scaling Verification)
- Trong và ngay sau các đợt tải, ghi nhận ảnh chụp trực tiếp từ Kubernetes Metrics Server & AWS EC2:
  - `kubectl -n ticketstage get hpa` (theo dõi CPU/RAM thực tế và số replica scale tự động: `api-gateway 2→20`, `catalog 2→20`, `waiting-room 2→12`).
  - `kubectl -n ticketstage get pods` (xác nhận `0 Restarts`, theo dõi pod mới chuyển sang `Running`).
  - `kubectl get nodes -L eks.amazonaws.com/nodegroup` (xác nhận Cluster Autoscaler tự thuê thêm EC2 Spot `t4g.small` lên đủ `8/8` node và 2 node `system-on-demand` vẫn `Ready`).
- Áp dụng **vòng lặp Đo → Phân tích điểm nghẽn → Tối ưu → Đo lại cùng kịch bản** qua 3 mốc (GĐ 1 Atlas `M0` gốc → GĐ 2 Atlas `M0` tối ưu truy vấn → GĐ 3 MongoDB 8.0 EC2 `m7i-flex.large`) để định lượng chính xác hiệu quả của từng quyết định kiến trúc.
