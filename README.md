# 🏛️ Hệ Thống Theo Dõi, Tra Cứu & Cảnh Báo Hồ Sơ Một Cửa (Web & PWA)

> Phiên bản **v1.6.2** (Web & PWA triển khai qua **Vercel**) — Theo dõi tiến độ xử lý hồ sơ, cảnh báo thiếu file kết quả (`Chưa KQ`), tra cứu liên thông Một Cửa & VPDT Đồng Tháp, thống kê báo cáo và cập nhật trực tiếp phân công chuyên viên qua Google Sheets API v4.

---

## 🌟 TÍNH NĂNG NỔI BẬT (v1.6.2)

1. **Giao diện 4 tab chính gọn nhẹ & tối ưu di động (`≤ 760px`)**:
   - **🚨 Cảnh báo**: Theo dõi hồ sơ `HẾT HẠN` / `SẮP HẾT HẠN`, bộ chọn **Lĩnh vực cần cảnh báo (Cột D)** lọc tức thì và dùng chung cho tab `Chưa KQ` (mặc định *Tài nguyên nước*).
   - **📎 Chưa KQ**: Đọc riêng sheet `"Chưa KQ"` (cấu trúc cột giống `"Nhập DL"`, tách biệt khỏi KPI/Tra cứu nhưng tự động ghép **Chuyên viên** từ `"Phân công"`). Hỗ trợ:
     - Link mở xử lý trực tiếp trên Một Cửa: `motcuannmt.mae.gov.vn/vi/dossier/processing?code=<mã>`
     - Link tra cứu văn bản trên **VPDT Đồng Tháp** theo **Chủ hồ sơ** (fallback Người nộp)
     - Nút **📋 Sao chép DS nhắc** (gom theo chuyên viên, kèm link xử lý để dán Zalo/email)
     - Nút **📥 Xuất Excel** (2 sheet: `Danh_sach_Chua_KQ` + `Tong_hop_Chuyen_vien`)
   - **🔍 Tra cứu**: Tìm kiếm nhanh toàn bộ hồ sơ, hiển thị thêm dòng **Chủ hồ sơ** khi khác Người nộp.
   - **📊 Thống kê**: Biểu đồ SVG thuần, bảng phân tích đa chiều, hai nút xuất Excel đặt cạnh nhau (**`📥 Xuất theo bộ lọc`** / **`📊 Xuất toàn bộ`**) và cảnh báo kiểm tra thiếu chuyên viên (cho phép quay lại danh sách sau khi bổ sung).
   - **Ngăn kéo (Drawer) góc phải**: `📖 Hướng dẫn` và `⚙️ Cài đặt` (4 nhóm: *Dữ liệu*, *Quy tắc*, *Sao lưu*, *Beta — Giám sát từng bước*).
2. **Dòng trạng thái kết nối trực tiếp trên Header**:
   - Hiển thị thời điểm và số hồ sơ thực tế (`Kết nối lúc HH:MM · N hồ sơ`) trên cả desktop lẫn mobile; ẩn các badge số `0` và thay thế 5 thẻ KPI `0` bằng thông báo trạng thái rõ ràng khi chưa có dữ liệu.
3. **Đồng bộ Sheet `"Phân công"` qua Google OAuth 2.0**:
   - Chỉnh sửa/phân công chuyên viên ngay trong Modal Chi tiết hồ sơ.
   - Tùy chọn tự động bổ sung mã hồ sơ còn thiếu từ `"Nhập DL"` sang Sheet `"Phân công"` (chỉ ghi Cột B, bảo toàn `ARRAYFORMULA` STT ở Cột A).
4. **Chuẩn PWA & Thông báo đẩy qua Service Worker**:
   - Thông báo đẩy riêng cho cảnh báo hạn (`hsmc-alert`) và hồ sơ `"Chưa KQ"` (`hsmc-no-result`), gửi qua `ServiceWorkerRegistration.showNotification` để chạy tốt trên cả di động lẫn máy tính.
   - Tự động báo banner tải lại khi có bản cập nhật PWA mới (`?v=1.6.2` / `hsmc-cache-v1.6.2`).
5. **Serverless Proxy (`api/proxy.js`)**:
   - Trung gian vượt CORS, whitelist chỉ cho phép `docs.google.com/spreadsheets/d/`, `calendar.google.com` và `date.nager.at`.

---

## 🚀 TRIỂN KHAI LÊN VERCEL

1. Đẩy kho mã lên GitHub (`https://github.com/DangNhu192/Dashboard_DCV_MT`).
2. Truy cập **[vercel.com](https://vercel.com)** → **Add New… → Project** → Import repository `Dashboard_DCV_MT`.
3. **Framework Preset**: `Other` (hoặc mặc định) → bấm **Deploy**.
4. Nếu dùng tính năng ghi trực tiếp Sheet `"Phân công"`, cấu hình **Authorized JavaScript origins** và **Authorized redirect URIs** (có dấu `/` cuối) trong Google Cloud Console theo đúng URL hiển thị trong **Cài đặt → Dữ liệu → Google OAuth 2.0**.

---

## 📁 CẤU TRÚC THƯ MỤC DỰ ÁN

```text
Dashboard_DCV_MT/
├── api/
│   └── proxy.js             # Vercel Serverless Function (whitelist GSheets, GCalendar, Nager.Date)
├── public/
│   ├── icons/               # Biểu tượng ứng dụng PWA (16, 48, 128, 192, 512px)
│   ├── index.html           # Giao diện chính (4 tab, drawer Cài đặt/Hướng dẫn, responsive mobile)
│   ├── core.js              # Logic lõi dùng chung (CSV, tính hạn, Chưa KQ, VPDT, XLSX, Sheets API)
│   ├── charts.js            # Thư viện vẽ biểu đồ thống kê SVG thuần
│   ├── app.js               # Bộ điều khiển giao diện Web, IndexedDB, OAuth 2.0, SW Notification
│   ├── manifest.json        # Cấu hình PWA Web App Manifest
│   └── sw.js                # Service Worker (hsmc-cache-v1.6.2) & xử lý click thông báo
├── vercel.json              # Cấu hình định tuyến máy chủ Vercel
├── package.json             # Thông tin gói dự án (v1.6.2)
├── Push_To_GitHub.bat       # Script đẩy nhanh mã nguồn lên GitHub
├── .gitignore               # Tệp loại trừ cho Git
└── README.md                # Tài liệu hướng dẫn sử dụng và triển khai
```

---

## 🔒 AN TOÀN & BẢO MẬT

- **API Proxy**: `api/proxy.js` chỉ chuyển tiếp request `GET` HTTPS tới `docs.google.com/spreadsheets/d/`, `calendar.google.com` và `date.nager.at`.
- **Dữ liệu cục bộ**: Cấu hình lưu trong `localStorage`; danh sách hồ sơ (`allDossiers`, `currentAlerts`, `noResultDossiers`) lưu trong `IndexedDB` trên trình duyệt người dùng.
- **Xuất / Nhập cấu hình JSON**: Hỗ trợ sao lưu toàn bộ cấu hình (bao gồm `noResultSheetName`, `autoSyncMissingCodes`, ngày nghỉ, ánh xạ cột...).

---

> 🏢 **Hệ Thống Theo Dõi Hồ Sơ Một Cửa** — *Đồng hành cùng nền hành chính công hiện đại, minh bạch và đúng hạn.*
