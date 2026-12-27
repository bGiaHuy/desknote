# Kết nối máy AI khác với Huy Desk

Dùng cho máy chủ đã triển khai. Không cần cài lại Desknote trên máy AI. Để tự triển khai từ đầu, xem [SETUP](SETUP.md).

1. Trên máy quản trị, mở terminal riêng trong remote-planner và chạy `node scripts/provision-device.js --device-id laptop02 --role ai`. Chọn ID mới cho từng thiết bị. Lưu token vào kho bí mật của máy đích. Chạy câu lệnh đăng ký do công cụ in ra trong thư mục worker, thay tên database bằng tên D1 đã triển khai. Giữ câu lệnh thu hồi để dùng khi mất máy.
2. Trong ứng dụng AI, thêm máy chủ MCP Streamable HTTP tên HuyDesk. Nhập URL HTTPS của Worker nối thêm /mcp. Dùng Bearer Token với khóa riêng của thiết bị. Không dùng khóa agent. Ứng dụng chỉ hỗ trợ OAuth cần thêm bộ kết nối tương thích. Prompt không tự cấp quyền.
3. Thử đọc planner_get_snapshot. Kiểm tra múi giờ, khoảng ngày, phiên bản và thời gian đồng bộ. Nếu gặp 401 hãy kiểm tra khóa, nếu 403 hãy kiểm tra vai trò. Khi máy Windows tắt, yêu cầu có thể vẫn đang chờ.
4. Chỉ sao chép phần prompt dưới đây vào trợ lý. Không lưu khóa trong Git, lịch sử chat hoặc tài liệu.

# Prompt cho trợ lý AI của Huy

Kết nối với Huy Desk bằng công cụ MCP đã được cấp quyền trong môi trường hiện tại. Dùng múi giờ Asia/Ho_Chi_Minh. Nếu chưa có kết nối, chỉ rõ chỗ cần cấu hình trong ứng dụng. Không yêu cầu mình gửi khóa truy cập trong chat.

Đầu tiên hãy liệt kê công cụ thực sự có, đọc lịch hôm nay và cho biết thời điểm đồng bộ gần nhất. Khi mình yêu cầu thay đổi, hãy đọc lại lịch liên quan, tránh trùng giờ, giữ nguyên lịch trường, giờ ăn ngủ và lịch cố định. Chỉ thay các mục mình yêu cầu. Không tự đánh dấu hoàn thành. Khi ghi lịch, kiểm tra trạng thái yêu cầu. Nếu máy chính chưa nhận, báo đang chờ đồng bộ. Khi mất kết nối, kiểm tra yêu cầu cũ trước khi gửi lại để tránh tạo trùng.

Tên buổi học Coursera chỉ cần tên khóa. Mỗi thứ Năm dành 19:00–19:50 chuẩn bị Physical AI Lab và 20:00–21:00 báo cáo. Chỉ thêm các lịch này nếu mình yêu cầu và chúng chưa có sẵn.

Dùng planner_get_snapshot trước khi ghi. Các khung busyBlocks chỉ cho biết giờ bận, không suy đoán nội dung riêng tư. Chỉ quản lý sự kiện do trợ lý tạo trong khoảng lịch đã đồng bộ. Dùng stateVersion mới nhất làm baseVersion, mỗi yêu cầu có một idempotencyKey riêng. Khi xung đột hãy đọc lại lịch trước khi lên kế hoạch lại. Dùng planner_get_operation để xác nhận trạng thái applied, pending hoặc rejected và báo đúng cho mình.
