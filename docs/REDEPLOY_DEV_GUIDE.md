# Hướng dẫn Deploy lại Hạ tầng & Ứng dụng TicketStage — Nhánh `dev` (`ap-southeast-2`)

> Bản sao đồng bộ với `ticket-infra/docs/REDEPLOY_DEV_GUIDE.md` để lưu cùng mã nguồn ứng dụng trên nhánh `dev`.

Tài liệu này hướng dẫn từng bước dựng lại toàn bộ môi trường `dev` của TicketStage (AWS EKS + Redis + Amazon MQ + MongoDB Atlas + S3/CloudFront + Observability + 7 Microservices + Frontend) từ nhánh `dev` sau khi đã `destroy` để tiết kiệm chi phí/credit.

> **Lưu ý bảo mật:** Tuyệt đối **không** commit mật khẩu, MongoDB Atlas API Key, JWT secret, hoặc connection string vào Git. Mọi biến bí mật đều nạp qua biến môi trường (`TF_VAR_*`) hoặc AWS Secrets Manager khi triển khai.

---

## 1. Điều kiện tiên quyết & Thông số cố định

### Công cụ cần cài đặt
- **AWS CLI v2** (`aws --version`), hỗ trợ `aws login`
- **Terraform** `>= 1.5` (`terraform version`)
- **kubectl** (`kubectl version --client`)
- **Docker Desktop** có `docker buildx` hỗ trợ build `linux/arm64`
- **Node.js** `>= 20` & `npm`
- **MongoDB Atlas CLI** (`atlas --version`)

### Thông số môi trường `dev`
- **AWS Account ID:** `916718108125` (profile `location-app`)
- **AWS Region:** `ap-southeast-2` (Sydney)
- **Terraform Remote State (được giữ lại sau destroy, chi phí ~$0/tháng):**
  - S3 Bucket: `ticketstage-tfstate-916718108125-ap2`
  - DynamoDB Lock Table: `ticketstage-terraform-locks-ap2`
- **Hai repo tương ứng (cùng checkout nhánh `dev`):**
  - App: `PlatypusInAHat/ticket-booking` → `C:\DA\app`
  - Infra: `PlatypusInAHat/ticket-infra` → `C:\DA\infra`

### Ràng buộc đặc thù của tài khoản Free Tier (`916718108125`)
1. Chỉ được phép tạo EC2 thuộc nhóm **Free Tier eligible** → giữ nguyên `t4g.small` (ARM64, 2 vCPU / 2 GB RAM) trong `infra/aws/terraform/environments/dev/terraform.tfvars`.
2. SCP chặn `kms:TagResource` tại `us-east-1` → giữ `enable_waf_logging = false` trong `terraform.tfvars`.
3. Toàn bộ backend image phải build theo kiến trúc **`linux/arm64`** khớp với node Graviton `t4g.small`.

---

## 2. Bước 1 — Đăng nhập AWS & Cấu hình `credential_process` cho Terraform

```powershell
aws login --profile location-app --region ap-southeast-2
aws sts get-caller-identity --profile location-app --region ap-southeast-2

$tfAwsConfig = "$env:TEMP\ticketstage-aws-tf-config"
@"
[profile location-app-auto]
region = ap-southeast-2
credential_process = aws configure export-credentials --profile location-app --format process
"@ | Set-Content -Path $tfAwsConfig -Encoding Ascii

$env:AWS_CONFIG_FILE = $tfAwsConfig
$env:AWS_PROFILE = "location-app-auto"
$env:AWS_REGION = "ap-southeast-2"
$env:AWS_DEFAULT_REGION = "ap-southeast-2"
```

---

## 3. Bước 2 — Triển khai 5 tầng Terraform (`00` → `04`)

Đặt biến chung:
```powershell
$INFRA_TF = "C:\DA\infra\aws\terraform"
$VAR_FILE = "$INFRA_TF\environments\dev\terraform.tfvars"
$STATE_BUCKET = "ticketstage-tfstate-916718108125-ap2"
$LOCK_TABLE = "ticketstage-terraform-locks-ap2"
$REGION = "ap-southeast-2"
$MY_IP = (Invoke-RestMethod "https://checkip.amazonaws.com").Trim()
```

### Thứ tự chạy từng tầng:
1. **`00-networking`:** `terraform init -reconfigure` (key `dev/00-networking/terraform.tfstate`) → `terraform apply -auto-approve -var-file=$VAR_FILE -var="aws_region=$REGION"`.
2. **`01-kubernetes`:** truyền `$env:TF_VAR_endpoint_public_access="true"` và `$env:TF_VAR_cluster_endpoint_public_access_cidrs="[`"$MY_IP/32`"]"` cùng `terraform_state_bucket`/`terraform_state_region` → `terraform apply`. Sau đó:
   ```powershell
   aws eks update-kubeconfig --name dev-eks --region $REGION --profile location-app
   kubectl apply -f C:\DA\infra\k8s\base\storageclass.yaml
   ```
3. **`02-data`:** mặc định dùng **tự dựng MongoDB 8.0 trên EC2 Private Subnet (`mongodb_mode = "ec2"`, `m7i-flex.large` 8 GB RAM + `gp3` 30 GiB 3.000 IOPS + Replica Set `rs0`, không cần Atlas API key)** — chỉ cần nạp `TF_VAR_mongodb_username/password`, `TF_VAR_mq_admin_*`, `TF_VAR_redis_auth_token` → `terraform apply` (nếu muốn quay lại Atlas M0 thì đổi `mongodb_mode = "atlas"`). Sau đó mở Security Group từ EKS Cluster SG (`eks-cluster-sg-dev-eks-*`) sang Redis SG (`6379`) và Amazon MQ SG (`5671-5672`).
4. **`03-storage`:** nạp `TF_VAR_mongodb_connection_string`, `TF_VAR_jwt_secret`, `TF_VAR_rabbitmq_*`, `TF_VAR_redis_connection_url`, `TF_VAR_eks_service_account_role_arn` → `terraform apply`.
5. **`04-observability`:** (tùy chọn) `terraform apply` để cài CloudWatch + Prometheus/Grafana/Tempo/OTel Collector (yêu cầu đã apply `storageclass.yaml`).

*(Chi tiết từng câu lệnh PowerShell đầy đủ nằm trong `ticket-infra/docs/REDEPLOY_DEV_GUIDE.md`.)*

---

## 4. Bước 3 — Build ARM64 Backend, Deploy K8s & Frontend

1. **Build & Push 7 ECR images (`linux/arm64`):**
   ```powershell
   $ECR = "916718108125.dkr.ecr.ap-southeast-2.amazonaws.com"
   $TAG = "dev-$(Get-Date -Format 'yyyyMMdd')-opt"
   aws ecr get-login-password --region ap-southeast-2 --profile location-app |
     docker login --username AWS --password-stdin $ECR

   docker buildx build --platform linux/arm64 `
     -f C:\DA\app\backend\Dockerfile `
     -t "$ECR/dev/api-gateway:$TAG" `
     -t "$ECR/dev/auth-service:$TAG" `
     -t "$ECR/dev/catalog-service:$TAG" `
     -t "$ECR/dev/booking-service:$TAG" `
     -t "$ECR/dev/checkin-service:$TAG" `
     -t "$ECR/dev/notification-service:$TAG" `
     -t "$ECR/dev/waiting-room-service:$TAG" `
     --push C:\DA\app\backend
   ```
2. **Cập nhật `C:\DA\infra\k8s\overlays\dev\kustomization.yaml`** với domain CloudFront mới & `$TAG`.
3. **Tạo `Secret/ticketstage-secrets`** trong namespace `ticketstage` (JWT, Internal Key, Waiting Room Secret, RabbitMQ URL, Redis URL, 5 MongoDB URIs) rồi `kubectl apply -k C:\DA\infra\k8s\overlays\dev`.
4. **Seed dữ liệu mẫu:** `node C:\DA\app\backend\scripts\seedMicroservices.js`.
5. **Build & Upload Frontend:**
   ```powershell
   Push-Location C:\DA\app\frontend
   $env:VITE_API_URL = "/api"; $env:VITE_ALLOW_MOCK_PAYMENT = "true"
   npm ci; npm run build
   Pop-Location
   aws s3 sync C:\DA\app\frontend\dist s3://dev-frontend-916718108125/ --delete --sse AES256 --region ap-southeast-2 --profile location-app
   ```
   Cấu hình CloudFront OAC + thêm Origin ALB cho `/api/*` và `/health/*`, sau đó tạo invalidation `/*`.

---

## 5. Bước 4 — Destroy sạch khi không sử dụng

1. Xóa `Ingress` và namespace `ticketstage` trước để ALB Controller & EBS CSI tự giải phóng ALB/EBS.
2. Gỡ SG rule mở tay trên Redis/MQ, dọn S3 objects/versions và ECR images.
3. Chạy `terraform destroy` ngược từ `04-observability` → `03-storage` → `02-data` → `01-kubernetes` → `00-networking`.
4. Xóa CloudFront OAC tạo tay & API Key tạm của MongoDB Atlas; giữ lại S3 state bucket + DynamoDB lock table.
