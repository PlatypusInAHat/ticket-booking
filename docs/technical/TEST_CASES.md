# Bộ kiểm thử TicketStage

## Catalog và trải nghiệm đọc dữ liệu

- Mở Home và Events đồng thời: chỉ phát sinh một cặp request events/tickets trong vòng 30 giây.
- Refresh catalog: dữ liệu cũ bị bỏ qua, request mới được gửi và lỗi hiển thị nút thử lại.
- API catalog chậm hơn 12 giây: FE hiển thị lỗi có hướng dẫn thử lại, không treo spinner vô hạn.
- API trả danh sách rỗng: hiển thị empty state, không lỗi `map is not a function`.
- Event có `session`: populate dùng `EventSession`, không phát sinh lỗi model chưa đăng ký.

## Auth và phiên đăng nhập

- Access token hết hạn: các request 401 đồng thời chỉ tạo một refresh request.
- Refresh token hết hạn hoặc bị thu hồi: xóa session local và chuyển về `/login`.
- Đăng xuất: token, user và thời gian hết hạn bị xóa.

## Mua vé và tồn kho

- Hai request đồng thời mua số lượng cuối: tối đa một request thành công, không oversell.
- Booking pending hết hạn: chỉ worker claim thắng mới release inventory.
- Retry request tạo booking: cùng idempotency key không tạo booking thứ hai.
- Thanh toán mock ở production khi chưa bật cờ: bị từ chối.
- Webhook trùng transaction/provider reference: không ghi nhận thanh toán hai lần.

## Chờ và chống bot

- Request mua vé thiếu waiting-room token trong hot sale: trả 403/429 phù hợp.
- Client gửi lại token đã hết hạn hoặc sai event: bị từ chối.
- Client thiếu fingerprint hoặc user-agent đáng ngờ: tăng risk score/challenge.

## Vận hành

- `/health/live` không phụ thuộc DB/broker.
- `/health/ready` báo DOWN khi dependency bắt buộc không sẵn sàng.
- Consumer lỗi: retry theo backoff, sau số lần tối đa chuyển DLQ, không drop message.
- Outbox pending lâu: metric và alert xuất hiện.

## Lệnh kiểm thử

```powershell
cd backend
npm test -- --runInBand
cd ..\frontend
npm run build
```

Load test hot sale sau khi chuẩn bị dữ liệu:

```powershell
cd backend
npm run loadtest:prepare
npm run loadtest:hot-sale
```
