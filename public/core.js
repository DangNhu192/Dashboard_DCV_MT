/**
 * HSMC Core - Logic dùng chung cho Extension (background + giao diện) và Ứng dụng Desktop (.exe)
 * - Phân tích CSV chuẩn RFC 4180
 * - Phân tích ngày tháng (DD/MM/YYYY và YYYY-MM-DD)
 * - Tính ngày làm việc (loại trừ T7, CN, ngày lễ cố định + danh sách ngày nghỉ bổ sung cấu hình được)
 * - Tải CSV Google Sheet theo nhiều đường dẫn dự phòng
 * - Phân loại tiến độ hồ sơ khớp công thức Cột N của Google Sheet
 *
 * Tệp này không phụ thuộc DOM nên chạy được trong Service Worker (importScripts) lẫn trang HTML.
 */
(function (root) {
  "use strict";

  const HSMC = {};

  HSMC.VERSION = "1.6.2";
  HSMC.DEFAULT_SELECTED_SHEETS = ["Nhập DL"];
  HSMC.CALC_VERSION = 9; // v9: loại Đã rút/Không tiếp nhận khỏi khối lượng chuyên viên + hẹn trả hôm nay chưa quá giờ -> Sắp hết hạn + kiểm tra thiếu chuyên viên trước khi xuất Excel

  HSMC.DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1bXBWTDZdadH3TrJP76InWX--qj5fSC_6bYpdlg89rMo/edit?gid=342857175#gid=342857175";

  HSMC.SHEET_NAME = "Nhập DL";
  HSMC.NO_RESULT_SHEET_NAME = "Chưa KQ";
  HSMC.ASSIGNMENT_SHEET_NAME = "Phân công";
  HSMC.UNASSIGNED_LABEL = "Chưa phân công";
  HSMC.NON_SPECIALIST_LABELS = ["Đã rút hồ sơ", "Không được tiếp nhận", "Chưa phân công"];
  HSMC.DEFAULT_ASSIGNMENT_CONFIG = {
    sheetName: "Phân công",
    codeCol: "B",
    assigneeCol: "C"
  };

  HSMC.isNonSpecialistLabel = function (label) {
    if (!label) return true;
    const s = String(label).trim();
    return HSMC.NON_SPECIALIST_LABELS.includes(s);
  };

  /**
   * Nhãn hiển thị thay thế khi hồ sơ chưa có chuyên viên trong Sheet "Phân công":
   * - Trạng thái "Đã rút hồ sơ" -> "Đã rút hồ sơ"
   * - Trạng thái "Không được tiếp nhận" -> "Không được tiếp nhận"
   * - Các trường hợp còn lại -> "Chưa phân công"
   */
  HSMC.getSpecialistFallbackLabel = function (item) {
    const normStatus = normalizeViText(item && item.trangThaiHoSo);
    if (normStatus === "da rut ho so") return "Đã rút hồ sơ";
    if (normStatus === "khong duoc tiep nhan") return "Không được tiếp nhận";
    return HSMC.UNASSIGNED_LABEL;
  };

  HSMC.getSpecialistDisplayLabel = function (item) {
    const locked = HSMC.getSpecialistEditLockReason(item);
    if (locked) return locked;
    const raw = item && item.chuyenVien ? String(item.chuyenVien).trim() : "";
    return raw || HSMC.getSpecialistFallbackLabel(item);
  };

  /**
   * Trả về tên chuyên viên thực sự đang phụ trách (trả "" nếu hồ sơ Đã rút / Không được tiếp nhận hoặc chưa phân công).
   */
  HSMC.getAssignedSpecialistName = function (item) {
    if (!item || HSMC.isSpecialistEditLocked(item)) return "";
    const raw = item.chuyenVien ? String(item.chuyenVien).trim() : "";
    return raw && !HSMC.isNonSpecialistLabel(raw) ? raw : "";
  };

  HSMC.isAssignedSpecialist = function (item) {
    return !!HSMC.getAssignedSpecialistName(item);
  };

  /**
   * Tìm các hồ sơ chưa điền tên chuyên viên (đã loại trừ Đã rút hồ sơ / Không được tiếp nhận)
   * để cảnh báo người dùng bổ sung trước khi xuất báo cáo Excel.
   */
  HSMC.findMissingSpecialistDossiers = function (list) {
    const completedMissing = [];
    const activeMissing = [];
    (Array.isArray(list) ? list : []).forEach((item) => {
      if (!item || HSMC.isSpecialistEditLocked(item)) return;
      if (HSMC.isAssignedSpecialist(item)) return;
      const isDone = (item.formulaStatus || "").startsWith("Hoàn thành") || HSMC.isMeaningfulCell(item.ngayKetThuc);
      if (isDone) completedMissing.push(item);
      else activeMissing.push(item);
    });
    return {
      completedMissing,
      activeMissing,
      allMissing: completedMissing.concat(activeMissing),
      total: completedMissing.length + activeMissing.length
    };
  };

  /**
   * Kiểm tra hồ sơ có bị khóa chỉnh sửa phân công chuyên viên hay không:
   * - Khóa đối với trạng thái "Đã rút hồ sơ" và "Không được tiếp nhận".
   */
  HSMC.getSpecialistEditLockReason = function (item) {
    const normStatus = normalizeViText(item && item.trangThaiHoSo);
    if (normStatus === "da rut ho so") return "Đã rút hồ sơ";
    if (normStatus === "khong duoc tiep nhan") return "Không được tiếp nhận";
    return "";
  };

  HSMC.isSpecialistEditLocked = function (item) {
    return !!HSMC.getSpecialistEditLockReason(item);
  };

  HSMC.GOOGLE_OAUTH_SCOPES = "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email";
  HSMC.DESKTOP_OAUTH_PREFERRED_PORT = 18472;

  // Cổng thông tin giải quyết TTHC Ngành NN&MT
  HSMC.DOSSIER_SEARCH_BASE_URL = "https://motcuannmt.mae.gov.vn/vi/dossier/search";

  /**
   * Tạo link tra cứu hồ sơ trực tiếp trên Cổng Một Cửa điện tử theo mã hồ sơ
   * @param {string} code Mã hồ sơ (VD: H20.42-260914-101100)
   * @returns {string} URL tra cứu đầy đủ
   */
  HSMC.buildDossierSearchUrl = function (code) {
    const cleanCode = code ? String(code).trim() : "";
    const params = [
      `code=${encodeURIComponent(cleanCode)}`,
      "identity=",
      "applicant=",
      "page=1",
      "size=10",
      "sector=",
      "applyMethod=",
      "province=",
      "ward=",
      "ownerFullname=",
      "acceptFrom=",
      "acceptTo=",
      "status=",
      "remindId=",
      "sortId=0",
      "applicantOrganization=",
      "appointmentFrom=",
      "appointmentTo=",
      "resultReturnedFrom=",
      "resultReturnedTo=",
      "receiptCode=",
      "taxCode=",
      "resPerson=",
      "dossierProcessingStatus=",
      "vnpostStatus=",
      "phoneNumberApply=",
      "advFilingFrom=",
      "advFilingTo="
    ];
    return `${HSMC.DOSSIER_SEARCH_BASE_URL}?${params.join("&")}`;
  };

  // Link xử lý trực tiếp hồ sơ trên Một Cửa điện tử (dùng riêng cho tab "Chưa KQ")
  HSMC.DOSSIER_PROCESSING_BASE_URL = "https://motcuannmt.mae.gov.vn/vi/dossier/processing";

  /**
   * Tạo link mở hồ sơ đang xử lý trên Cổng Một Cửa điện tử theo mã hồ sơ
   * @param {string} code Mã hồ sơ
   * @returns {string} URL xử lý
   */
  HSMC.buildDossierProcessingUrl = function (code) {
    const cleanCode = code ? String(code).trim() : "";
    return `${HSMC.DOSSIER_PROCESSING_BASE_URL}?code=${encodeURIComponent(cleanCode)}`;
  };

  // Link tra cứu văn bản trên Hệ thống Quản lý văn bản & Điều hành Đồng Tháp (VPDT)
  HSMC.VPDT_SEARCH_BASE_URL = "https://vpdt.dongthap.gov.vn/vi/document-process/list/5f714e2014da8fc5f9218362";

  /**
   * Tạo link tra cứu VPDT Đồng Tháp theo Chủ hồ sơ (ưu tiên Cột I, fallback Cột J Người nộp).
   * Trả về chuỗi rỗng "" nếu cả hai đều trống.
   */
  HSMC.buildVpdtSearchUrl = function (ownerName, fallbackSubmitter) {
    const keyword = String(ownerName || "").trim() || String(fallbackSubmitter || "").trim();
    if (!keyword) return "";
    return `${HSMC.VPDT_SEARCH_BASE_URL}?keyword=${encodeURIComponent(keyword)}`;
  };

  // 4 trạng thái Cột L được xem là đã kết thúc theo đúng công thức Google Sheet (khi Cột H trống)
  HSMC.FORMULA_FINAL_STATUSES = [
    "Đã rút hồ sơ",
    "Dừng xử lý",
    "Chờ rút hồ sơ",
    "Không được tiếp nhận"
  ];

  // Trạng thái Cột L thuộc nhóm đã kết thúc (dùng để loại khỏi danh sách mặc định cần theo dõi hạn)
  HSMC.FINAL_STATUSES = [
    "Đã trả kết quả",
    "Đã xử lý xong",
    "Đã rút hồ sơ",
    "Chờ rút hồ sơ",
    "Dừng xử lý",
    "Không được tiếp nhận",
    "Hoàn thành",
    "Hoàn thành trước hạn",
    "Hoàn thành đúng hạn",
    "Hoàn thành trễ hạn"
  ];

  function normalizeViText(text) {
    if (!text) return "";
    return String(text)
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .replace(/\s+/g, " ");
  }

  // Kiểm tra 4 trạng thái kết thúc theo công thức Sheet (rút hồ sơ, dừng xử lý, chờ rút, không được tiếp nhận)
  HSMC.isFormulaFinalStatus = function (statusText) {
    const s = normalizeViText(statusText);
    if (!s) return false;
    return HSMC.FORMULA_FINAL_STATUSES.some((f) => s === normalizeViText(f));
  };

  // Kiểm tra một trạng thái có thuộc nhóm kết thúc nói chung hay không (dùng gợi ý checkbox Cài đặt)
  HSMC.isFinalStatus = function (statusText) {
    if (!statusText) return false;
    const s = normalizeViText(statusText);
    if (s.includes("da tra ket qua") || s.includes("da tra kq") || s.includes("da xu ly xong") ||
        s.includes("rut ho so") || s.includes("dung xu ly") || s.includes("khong duoc tiep nhan") ||
        s.includes("tu choi") || s.includes("hoan thanh")) {
      return true;
    }
    return HSMC.FINAL_STATUSES.some((f) => {
      const fn = normalizeViText(f);
      return s === fn || s.includes(fn);
    });
  };

  // Tự động nhận diện trạng thái đang xử lý cần theo dõi hạn (mọi trạng thái quét được NGOẠI TRỪ nhóm kết thúc)
  HSMC.isMonitoredStatusByDefault = function (statusText) {
    if (!statusText) return false;
    const trimmed = String(statusText).trim();
    if (!trimmed || /^[a-f0-9]{24}$/i.test(trimmed)) return false;
    return !HSMC.isFinalStatus(trimmed);
  };

  // Lĩnh vực Cột D cần cảnh báo mặc định
  HSMC.DEFAULT_SELECTED_FIELDS = ["Tài nguyên nước"];

  // Trạng thái Cột L cần đối chiếu thời hạn (mặc định chuẩn - 9/14 trạng thái từ dữ liệu thực tế của hệ thống Một cửa)
  HSMC.DEFAULT_ACTIVE_STATUSES = [
    "Chờ xử lý",
    "Có kết quả",
    "Duyệt hồ sơ",
    "Đã có kết quả",
    "Đang xử lý",
    "Được tiếp nhận",
    "Mới đăng ký",
    "Phân công xử lý",
    "Phê duyệt"
  ];

  // Ngày nghỉ bổ sung năm 2026 cho CB-CC-VC (theo thông báo lịch nghỉ lễ 2026).
  // Ngày lễ cố định 01/01, 30/04, 01/05, 02/09 đã được tính sẵn, không cần nhập lại.
  HSMC.DEFAULT_EXTRA_HOLIDAYS =
    "02/01/2026\n16/02/2026-20/02/2026\n27/04/2026\n31/08/2026\n01/09/2026";

  HSMC.DEFAULTS = {
    // Cảnh báo "Sắp hết hạn" theo tỷ lệ % thời gian còn lại (khớp công thức Google Sheet: 3–15 ngày ≤40%, >15 ngày ≤30%)
    warnPercentMid: 40,       // thủ tục có tổng hạn từ 3 đến 15 ngày (0,4)
    warnPercentLong: 30,      // thủ tục có tổng hạn trên 15 ngày (0,3)
    calcMethod: "calendar_days",
    checkInterval: 30,
    ruleVersion: 9
  };

  /** Đọc ngưỡng % cảnh báo từ cấu hình (chấp nhận 1 – 95%), sai định dạng → giá trị mặc định */
  HSMC.readWarnPercent = function (value, def) {
    const n = Number(value);
    if (value === undefined || value === null || value === "" || isNaN(n)) return def;
    return Math.min(95, Math.max(1, Math.round(n * 10) / 10));
  };

  /** Giữ tương thích ngược nếu cấu hình cũ còn gọi readWarnDays */
  HSMC.readWarnDays = function (value, def) {
    const n = Number(value);
    if (value === undefined || value === null || value === "" || isNaN(n)) return def;
    return Math.min(30, Math.max(0.5, n));
  };

  // Trình duyệt dùng để mở liên kết ngoài (Cổng Một Cửa, Google Sheet) - chỉ áp dụng bản Desktop
  HSMC.LINK_BROWSERS = [
    { id: "default", name: "Trình duyệt mặc định của Windows" },
    { id: "chrome", name: "Google Chrome" },
    { id: "edge", name: "Microsoft Edge" },
    { id: "coccoc", name: "Cốc Cốc" },
    { id: "firefox", name: "Mozilla Firefox" },
    { id: "brave", name: "Brave" },
    { id: "app", name: "Cửa sổ của ứng dụng (hồ sơ riêng, chưa đăng nhập)" }
  ];
  HSMC.DEFAULT_LINK_BROWSER = "default";

  // Nhóm tiến độ chuẩn (dùng cho thống kê, biểu đồ, bộ lọc)
  HSMC.PROGRESS = {
    OVERDUE: "Hết hạn",
    NEAR: "Sắp hết hạn",
    PROCESSING: "Đang xử lý",
    DONE_EARLY: "Hoàn thành trước hạn",
    DONE_ONTIME: "Hoàn thành đúng hạn",
    DONE_LATE: "Hoàn thành trễ hạn",
    DONE: "Hoàn thành"
  };

  // Ánh xạ vị trí cột mặc định (chuẩn Cột A-L ban đầu)
  HSMC.DEFAULT_COLUMN_MAPPING = {
    stt: "A",
    maHoSo: "B",
    tenThuTuc: "C",
    tenLinhVuc: "D",
    noiDung: "E",
    ngayTiepNhan: "F",
    ngayHenTra: "G",
    ngayKetThuc: "H",
    chuHoSo: "I",
    nguoiNop: "J",
    soDienThoai: "K",
    trangThaiHoSo: "L"
  };

  // Danh mục trường thông tin hồ sơ cho phép cấu hình cột
  HSMC.COLUMN_FIELDS = [
    { key: "stt", label: "Số thứ tự (STT)", defaultCol: "A", required: false },
    { key: "maHoSo", label: "Mã hồ sơ", defaultCol: "B", required: true },
    { key: "tenThuTuc", label: "Tên thủ tục hành chính", defaultCol: "C", required: true },
    { key: "tenLinhVuc", label: "Tên lĩnh vực", defaultCol: "D", required: false },
    { key: "noiDung", label: "Nội dung yêu cầu giải quyết", defaultCol: "E", required: false },
    { key: "ngayTiepNhan", label: "Ngày tiếp nhận (dd/mm/yyyy hh:mm:ss)", defaultCol: "F", required: true },
    { key: "ngayHenTra", label: "Ngày hẹn trả (dd/mm/yyyy hh:mm:ss)", defaultCol: "G", required: true },
    { key: "ngayKetThuc", label: "Ngày kết thúc xử lý", defaultCol: "H", required: false },
    { key: "chuHoSo", label: "Chủ hồ sơ", defaultCol: "I", required: false },
    { key: "nguoiNop", label: "Người nộp hồ sơ", defaultCol: "J", required: false },
    { key: "soDienThoai", label: "Số điện thoại", defaultCol: "K", required: false },
    { key: "trangThaiHoSo", label: "Trạng thái hồ sơ", defaultCol: "L", required: true }
  ];

  // Chuyển ký tự cột (A, B, C, ... AA) sang chỉ số 0-based index
  HSMC.colLetterToIndex = function (letter) {
    if (letter === null || letter === undefined) return -1;
    if (typeof letter === "number") return letter >= 0 ? Math.floor(letter) : -1;
    const str = String(letter).trim().toUpperCase();
    if (!str || !/^[A-Z]+$/.test(str)) return -1;
    let idx = 0;
    for (let i = 0; i < str.length; i++) {
      idx = idx * 26 + (str.charCodeAt(i) - 64);
    }
    return idx - 1;
  };

  // Chuyển chỉ số 0-based index sang ký tự cột (0 -> A, 1 -> B, 26 -> AA)
  HSMC.indexToColLetter = function (idx) {
    if (typeof idx !== "number" || idx < 0) return "";
    let n = Math.floor(idx) + 1;
    let s = "";
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - m) / 26);
    }
    return s;
  };

  // Kiểm tra tiêu đề thuộc nhóm mô tả/phụ trợ (không phải cột ngày tháng) để tránh ghi đè nhầm F/G/H
  function isNonDateColumnHeader(h) {
    if (!h) return false;
    if (/^(ngay|thoi gian|thoi diem|gio)(?:[,/\-\s]|$)/.test(h)) return false;
    return /(?:^| )(hinh thuc|cach thuc|phuong thuc|kenh|can bo|chuyen vien|nguoi|don vi|co quan|bo phan|noi|dia chi|dia diem|trang thai|tinh trang|so ngay|ghi chu|ly do)(?: |$)/.test(h);
  }

  // Tự động phát hiện vị trí cột dựa trên dòng tiêu đề thực tế của Sheet (chấm điểm ưu tiên, chống ghi đè nhầm)
  HSMC.detectColumnMapping = function (headerRow) {
    if (!headerRow || !Array.isArray(headerRow)) return Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING);
    const mapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING);
    const bestScore = {};
    const assign = (field, letter, score) => {
      if (score > (bestScore[field] || 0)) {
        mapping[field] = letter;
        bestScore[field] = score;
      }
    };

    headerRow.forEach((colName, idx) => {
      const h = normalizeViText(colName);
      const letter = HSMC.indexToColLetter(idx);
      if (!h || !letter) return;

      const nonDate = isNonDateColumnHeader(h);

      if (h === "ma ho so" || h.includes("ma ho so") || h === "mahs") {
        assign("maHoSo", letter, 100);
      } else if (h.includes("mahs") || h.includes("so ho so")) {
        assign("maHoSo", letter, 50);
      } else if (h.includes("ten thu tuc")) {
        assign("tenThuTuc", letter, 100);
      } else if (h.includes("thu tuc") && !h.includes("ma thu tuc")) {
        assign("tenThuTuc", letter, 50);
      } else if (h.includes("ten linh vuc")) {
        assign("tenLinhVuc", letter, 100);
      } else if (h.includes("linh vuc") && !h.includes("ma linh vuc")) {
        assign("tenLinhVuc", letter, 50);
      } else if (h.includes("noi dung yeu cau") || h.includes("noi dung")) {
        assign("noiDung", letter, 100);
      } else if (h.includes("yeu cau")) {
        assign("noiDung", letter, 50);
      } else if (!nonDate && (h.includes("ngay tiep nhan") || h.includes("ngay gio tiep nhan") || h.includes("thoi gian tiep nhan") || h.includes("ngay nhan ho so") || h.includes("ngay tiep"))) {
        assign("ngayTiepNhan", letter, 100);
      } else if (!nonDate && (h === "tiep nhan" || (h.includes("tiep nhan") && (h.includes("ngay") || h.includes("thoi gian") || h.includes("gio"))))) {
        assign("ngayTiepNhan", letter, 60);
      } else if (!nonDate && h.includes("tiep nhan")) {
        assign("ngayTiepNhan", letter, 20);
      } else if (!nonDate && (h.includes("ngay hen tra") || h.includes("ngay gio hen tra") || h.includes("thoi gian hen tra") || h.includes("ngay hen"))) {
        assign("ngayHenTra", letter, 100);
      } else if (!nonDate && (h.includes("hen tra") || h.includes("han tra") || h.includes("han xu ly") || h.includes("han giai quyet"))) {
        assign("ngayHenTra", letter, 60);
      } else if (!nonDate && (h.includes("ngay ket thuc") || h.includes("ngay gio ket thuc") || h.includes("thoi gian ket thuc") || h.includes("ngay tra ket qua") || h.includes("ngay tra kq") || h.includes("ngay hoan thanh"))) {
        assign("ngayKetThuc", letter, 100);
      } else if (!nonDate && (h.includes("ket thuc xu ly") || h === "ket thuc" || h.includes("ket thuc"))) {
        assign("ngayKetThuc", letter, 60);
      } else if (!nonDate && (h.includes("tra ket qua") || h.includes("tra kq")) && !h.includes("hen tra")) {
        assign("ngayKetThuc", letter, 30);
      } else if (h.includes("chu ho so") || h.includes("ten chu")) {
        assign("chuHoSo", letter, 100);
      } else if (h.includes("nguoi nop") || h.includes("nguoi gui")) {
        assign("nguoiNop", letter, 100);
      } else if (h.includes("so dien thoai") || h.includes("dien thoai") || h.includes("sdt") || h.includes("so dt")) {
        assign("soDienThoai", letter, 100);
      } else if (h === "trang thai ho so" || h.includes("trang thai ho so")) {
        assign("trangThaiHoSo", letter, 100);
      } else if (h === "trang thai") {
        assign("trangThaiHoSo", letter, 80);
      } else if (h.includes("trang thai")) {
        assign("trangThaiHoSo", letter, 60);
      } else if (h.includes("tinh trang ho so") || h.includes("tinh trang")) {
        assign("trangThaiHoSo", letter, 40);
      } else if (h === "stt" || h === "so thu tu") {
        assign("stt", letter, 100);
      } else if (h.includes("so thu tu")) {
        assign("stt", letter, 50);
      }
    });
    return mapping;
  };

  // Tự động quét và phát hiện các bước quy trình thực tế từ dòng tiêu đề của Sheet (Phương án A)
  HSMC.detectWorkflowSteps = function (headerRow, columnMapping) {
    const mapping = columnMapping || (headerRow ? HSMC.detectColumnMapping(headerRow) : Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING));
    const deadlineCol = mapping.ngayHenTra || "G";
    const steps = [];

    // Bước 1: Tiếp nhận hồ sơ (gắn với cột ngày tiếp nhận thực tế F)
    const receiveCol = mapping.ngayTiepNhan || "F";
    steps.push({
      id: "step_tiep_nhan",
      name: "1. Tiếp nhận hồ sơ",
      dateCol: receiveCol,
      deadlineCol: deadlineCol
    });

    // Quét tìm các cột mốc trung gian nếu có trong Header
    if (Array.isArray(headerRow)) {
      const skipCols = new Set([mapping.ngayTiepNhan, mapping.ngayHenTra, mapping.ngayKetThuc].filter(Boolean));

      headerRow.forEach((colName, idx) => {
        const letter = HSMC.indexToColLetter(idx);
        if (!letter || skipCols.has(letter)) return;
        const h = normalizeViText(colName);
        if (h.includes("thu ly") || h.includes("tham dinh") || h.includes("chuyen mon")) {
          steps.push({
            id: "step_thu_ly_" + letter,
            name: `${steps.length + 1}. Thụ lý & Thẩm định (${colName})`,
            dateCol: letter,
            deadlineCol: deadlineCol
          });
        } else if (h.includes("trinh ky") || h.includes("phe duyet") || h.includes("ky duyet") || h.includes("lanh dao")) {
          steps.push({
            id: "step_phe_duyet_" + letter,
            name: `${steps.length + 1}. Trình ký & Phê duyệt (${colName})`,
            dateCol: letter,
            deadlineCol: deadlineCol
          });
        }
      });
    }

    // Bước kết thúc: Xử lý & Trả kết quả (gắn với cột kết thúc xử lý thực tế H)
    const finishCol = mapping.ngayKetThuc || "H";
    steps.push({
      id: "step_tra_kq",
      name: `${steps.length + 1}. Xử lý & Trả kết quả`,
      dateCol: finishCol,
      deadlineCol: deadlineCol
    });

    return steps;
  };

  // Cấu hình quy trình các bước chuẩn mẫu (dự phòng)
  HSMC.DEFAULT_WORKFLOW_STEPS = [
    { id: "step_tiep_nhan", name: "1. Tiếp nhận hồ sơ", dateCol: "F", deadlineCol: "G" },
    { id: "step_tra_kq", name: "2. Xử lý & Trả kết quả", dateCol: "H", deadlineCol: "G" }
  ];

  // ---------------------------------------------------------------
  // CSV
  // ---------------------------------------------------------------
  HSMC.parseFullCSV = function (text) {
    const rows = [];
    let currentRow = [];
    let currentField = "";
    let inQuotes = false;
    const s = String(text || "").replace(/^﻿/, "");

    for (let i = 0; i < s.length; i++) {
      const char = s[i];
      const nextChar = s[i + 1];

      if (char === '"') {
        if (inQuotes && nextChar === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === "," && !inQuotes) {
        currentRow.push(currentField.trim());
        currentField = "";
      } else if ((char === "\r" || char === "\n") && !inQuotes) {
        if (char === "\r" && nextChar === "\n") i++;
        currentRow.push(currentField.trim());
        if (currentRow.some((col) => col.length > 0)) rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else {
        currentField += char;
      }
    }
    if (currentField || currentRow.length > 0) {
      currentRow.push(currentField.trim());
      if (currentRow.some((col) => col.length > 0)) rows.push(currentRow);
    }
    return rows;
  };

  // ---------------------------------------------------------------
  // NGÀY THÁNG
  // ---------------------------------------------------------------
  function buildDate(y, m, d, hh, mm, ss) {
    if (y < 1900 || y > 2200 || m < 0 || m > 11 || d < 1 || d > 31) return null;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    const dt = new Date(y, m, d, hh || 0, mm || 0, ss || 0);
    // Loại bỏ ngày không tồn tại (VD 31/02 bị JS tự cuộn sang tháng 3)
    if (isNaN(dt.getTime()) || dt.getMonth() !== m || dt.getDate() !== d) return null;
    return dt;
  }

  function applyMeridiem(hour, meridiem) {
    if (!meridiem) return hour;
    const mer = String(meridiem).replace(/\./g, "").trim().toUpperCase();
    if (mer === "PM" || mer === "CH") {
      if (hour >= 1 && hour <= 11) return hour + 12;
      if (hour === 12) return 12;
      return hour;
    }
    if (mer === "AM" || mer === "SA") {
      if (hour === 12) return 0;
      return hour;
    }
    return hour;
  }

  function buildDayMonthDate(p1, p2, y, hh, mm, ss, preferMDY) {
    if (preferMDY) {
      const mdy = buildDate(y, p1 - 1, p2, hh, mm, ss);
      if (mdy) return mdy;
      if (p1 > 12 && p2 >= 1 && p2 <= 12) {
        return buildDate(y, p2 - 1, p1, hh, mm, ss);
      }
      return null;
    }
    const dmy = buildDate(y, p2 - 1, p1, hh, mm, ss);
    if (dmy) return dmy;
    if (p2 > 12 && p1 >= 1 && p1 <= 12) {
      return buildDate(y, p1 - 1, p2, hh, mm, ss);
    }
    return null;
  }

  /**
   * Kiểm tra ô dữ liệu có giá trị thực chất (bỏ khoảng trắng, ký tự ẩn, "-", "---", "N/A", "Chưa có"...).
   */
  HSMC.isMeaningfulCell = function (val) {
    if (val === null || val === undefined) return false;
    const cleaned = String(val).replace(/[\u200B-\u200D\uFEFF\u00A0]/g, " ").trim();
    if (!cleaned) return false;
    if (/^[-–—_./\\]+$/.test(cleaned)) return false;
    const norm = normalizeViText(cleaned);
    if (
      !norm ||
      norm === "n/a" ||
      norm === "na" ||
      norm === "null" ||
      norm === "none" ||
      norm === "chua co" ||
      norm === "khong co" ||
      norm === "#n/a" ||
      norm === "#value!" ||
      norm === "#ref!"
    ) {
      return false;
    }
    return true;
  };

  /**
   * Kiểm tra chuỗi ngày tháng có kèm thành phần giờ:phút rõ ràng hay chỉ có ngày.
   */
  HSMC.hasTimeComponent = function (dateStr) {
    if (!dateStr) return false;
    const cleaned = String(dateStr).replace(/"/g, "").trim();
    if (!cleaned) return false;
    if (/^\d{5}\.\d+$/.test(cleaned)) {
      const serial = parseFloat(cleaned);
      return serial >= 30000 && serial <= 65000 && Math.abs(serial - Math.floor(serial)) > 1e-9;
    }
    if (/^Date\(\d{4},\d{1,2},\d{1,2},\d{1,2},\d{1,2}(?:,\d{1,2})?\)$/.test(cleaned)) {
      return true;
    }
    return /(?:^|[\s,T\-])\d{1,2}:\d{2}(?::\d{2})?/.test(cleaned);
  };

  /**
   * Tự động nhận diện thứ tự ngày của sheet (false = DD/MM/YYYY chuẩn VN, true = MM/DD/YYYY kiểu Mỹ).
   * Chỉ chọn MDY khi có bằng chứng chắc chắn p2 > 12 và không có bằng chứng DMY (p1 > 12).
   */
  HSMC.detectSheetDateOrder = function (rows, colIndices) {
    if (!Array.isArray(rows) || rows.length <= 1 || !Array.isArray(colIndices)) return false;
    const validCols = colIndices.filter((c) => typeof c === "number" && c >= 0);
    if (validCols.length === 0) return false;
    let dmyVotes = 0;
    let mdyVotes = 0;
    const dateFirstRe = /^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})(?:[\s,T]|$)/;
    const timeFirstRe = /^\d{1,2}:\d{1,2}(?::\d{1,2})?(?:\.\d+)?(?:\s*(?:AM|PM|A\.M\.|P\.M\.|SA|CH)(?![A-Za-z\u00C0-\u024F\u1E00-\u1EFF]))?[\s,]+(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/i;

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      if (!cols) continue;
      for (let j = 0; j < validCols.length; j++) {
        const idx = validCols[j];
        if (idx >= cols.length) continue;
        const raw = String(cols[idx] || "").replace(/"/g, "").trim();
        if (!raw) continue;
        const m = raw.match(dateFirstRe) || raw.match(timeFirstRe);
        if (!m) continue;
        const p1 = +m[1];
        const p2 = +m[2];
        if (p1 > 12 && p2 >= 1 && p2 <= 12) dmyVotes++;
        else if (p2 > 12 && p1 >= 1 && p1 <= 12) mdyVotes++;
      }
    }
    return mdyVotes > 0 && dmyVotes === 0;
  };

  HSMC.parseCustomDate = function (dateStr, defaultHour, defaultMinute, defaultSecond, preferMDY) {
    if (!dateStr) return null;
    const cleaned = String(dateStr).replace(/"/g, "").trim();
    if (!cleaned) return null;

    const defH = defaultHour !== undefined ? defaultHour : 0;
    const defM = defaultMinute !== undefined ? defaultMinute : 0;
    const defS = defaultSecond !== undefined ? defaultSecond : 0;
    const isMDY = !!preferMDY;

    // 1. Số sê-ri ngày tháng Excel (VD: 46153 hoặc 46153.29846) theo UTC rồi quy về giờ địa phương
    if (/^\d{5}(?:\.\d+)?$/.test(cleaned)) {
      const serial = parseFloat(cleaned);
      if (serial >= 30000 && serial <= 65000) {
        const ms = Math.round((serial - 25569) * 86400 * 1000);
        const u = new Date(ms);
        if (!isNaN(u.getTime())) {
          const hasFraction = Math.abs(serial - Math.floor(serial)) > 1e-9;
          return buildDate(
            u.getUTCFullYear(),
            u.getUTCMonth(),
            u.getUTCDate(),
            hasFraction ? u.getUTCHours() : defH,
            hasFraction ? u.getUTCMinutes() : defM,
            hasFraction ? u.getUTCSeconds() : defS
          );
        }
      }
    }

    // 2. Giờ đứng trước ngày (VD: "08:30:00 27/05/2026", "2:30 CH 27/05/2026", "08:30:00 2026-05-27")
    const tf = cleaned.match(
      /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?(?:\s*(AM|PM|A\.M\.|P\.M\.|SA|CH)(?![A-Za-z\u00C0-\u024F\u1E00-\u1EFF]))?[\s,]+(\d{1,4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,4})$/i
    );
    if (tf) {
      const hh = applyMeridiem(+tf[1], tf[4]);
      const mm = +tf[2];
      const ss = +(tf[3] || 0);
      if (tf[5].length === 4) {
        return buildDate(+tf[5], +tf[6] - 1, +tf[7], hh, mm, ss);
      }
      if (tf[7].length === 4) {
        return buildDayMonthDate(+tf[5], +tf[6], +tf[7], hh, mm, ss, isMDY);
      }
    }

    // 3. Ngày đứng trước: DD/MM/YYYY hoặc MM/DD/YYYY (hỗ trợ dấu /, -, . và giờ 24h hoặc 12h AM/PM/SA/CH)
    const vn = cleaned.match(
      /^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})(?:[\s,T]+(?:-\s*)?(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?(?:\s*(AM|PM|A\.M\.|P\.M\.|SA|CH)(?![A-Za-z\u00C0-\u024F\u1E00-\u1EFF]))?)?/i
    );
    if (vn) {
      const hasTime = vn[4] !== undefined;
      const hh = hasTime ? applyMeridiem(+vn[4], vn[7]) : defH;
      const mm = hasTime ? +vn[5] : defM;
      const ss = hasTime ? +(vn[6] || 0) : defS;
      return buildDayMonthDate(+vn[1], +vn[2], +vn[3], hh, mm, ss, isMDY);
    }

    // 4. Định dạng ISO YYYY-MM-DD hoặc YYYY/MM/DD (hỗ trợ T, mili-giây và AM/PM/SA/CH)
    const iso = cleaned.match(
      /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[\s,T]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?(?:\s*(AM|PM|A\.M\.|P\.M\.|SA|CH)(?![A-Za-z\u00C0-\u024F\u1E00-\u1EFF]))?)?/i
    );
    if (iso) {
      const hasTime = iso[4] !== undefined;
      const hh = hasTime ? applyMeridiem(+iso[4], iso[7]) : defH;
      const mm = hasTime ? +iso[5] : defM;
      const ss = hasTime ? +(iso[6] || 0) : defS;
      return buildDate(+iso[1], +iso[2] - 1, +iso[3], hh, mm, ss);
    }

    // 5. Định dạng gviz kiểu Date(2026,4,11,7,9,47)
    const gv = cleaned.match(/^Date\((\d{4}),(\d{1,2}),(\d{1,2})(?:,(\d{1,2}),(\d{1,2})(?:,(\d{1,2}))?)?\)$/);
    if (gv) {
      const hasTime = gv[4] !== undefined;
      return buildDate(
        +gv[1],
        +gv[2],
        +gv[3],
        hasTime ? +gv[4] : defH,
        hasTime ? +gv[5] : defM,
        hasTime ? +(gv[6] || 0) : defS
      );
    }
    return null;
  };

  HSMC.GOOGLE_HOLIDAYS_ICS_URL =
    "https://calendar.google.com/calendar/ical/vi.vietnamese%23holiday%40group.v.calendar.google.com/public/basic.ics";
  HSMC.NAGER_HOLIDAYS_API_URL = "https://date.nager.at/api/v3/PublicHolidays";

  /**
   * Kiểm tra một ngày lễ có phải là ngày nghỉ làm việc chính thức theo Điều 112 Bộ luật Lao động 2019 không.
   * Loại trừ các ngày kỷ niệm/truyền thống ngành nghề (Dù Google Calendar gắn nhãn Ngày lễ).
   */
  HSMC.isOfficialVietnamHoliday = function (summary, desc) {
    if (!summary) return false;
    var normSummary = String(summary)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .toLowerCase();

    // Loại trừ ngày làm việc hoặc các ngày kỷ niệm ngành nghề/truyền thống không nghỉ làm việc
    var excludedKeywords = [
      "ngay lam viec", "van hoa", "di san", "thay thuoc", "nha giao", "phu nu",
      "doanh nhan", "bao chi", "thieu nhi", "thanh nien", "quan doi", "thuong binh"
    ];
    for (var i = 0; i < excludedKeywords.length; i++) {
      if (normSummary.includes(excludedKeywords[i])) return false;
    }

    if (desc && desc.includes("Ngày lễ kỷ niệm")) return false;

    // Các từ khóa ngày lễ chính thức theo Bộ luật Lao động 2019
    var officialKeywords = [
      "tet duong lich", "tet tay",
      "tet nguyen dan", "tet am lich", "giao thua", "tet",
      "gio to", "hung vuong",
      "giai phong", "chien thang",
      "lao dong",
      "quoc khanh"
    ];

    for (var j = 0; j < officialKeywords.length; j++) {
      if (normSummary.includes(officialKeywords[j])) return true;
    }

    return false;
  };

  /**
   * Phân tích tệp lịch .ics từ Google Calendar để trích xuất ngày nghỉ lễ chính thức của Việt Nam
   */
  HSMC.parseIcsHolidays = function (icsText, targetYear) {
    if (!icsText || typeof icsText !== "string") return [];
    var events = [];
    var blocks = icsText.split("BEGIN:VEVENT").slice(1);

    blocks.forEach(function (b) {
      var summaryMatch = b.match(/SUMMARY:(.+)/);
      var descMatch = b.match(/DESCRIPTION:(.+)/);
      var startMatch = b.match(/DTSTART(?:;VALUE=DATE)?:(\d{8})/);

      if (summaryMatch && startMatch) {
        var summary = summaryMatch[1].trim();
        var desc = descMatch ? descMatch[1].trim() : "";
        var dtStr = startMatch[1];
        var yr = parseInt(dtStr.slice(0, 4), 10);
        var mo = dtStr.slice(4, 6);
        var da = dtStr.slice(6, 8);

        if (!targetYear || yr === targetYear) {
          if (HSMC.isOfficialVietnamHoliday(summary, desc)) {
            events.push({
              date: da + "/" + mo + "/" + yr,
              isoDate: yr + "-" + mo + "-" + da,
              name: summary.replace(/\\,/g, ",").replace(/\\n/g, " ").trim(),
              year: yr
            });
          }
        }
      }
    });

    events.sort(function (a, b) { return a.isoDate.localeCompare(b.isoDate); });

    var unique = [];
    var seen = new Set();
    events.forEach(function (e) {
      if (!seen.has(e.isoDate)) {
        seen.add(e.isoDate);
        unique.push(e);
      }
    });

    return unique;
  };

  /**
   * Tải ngày nghỉ lễ tự động từ Google Calendar hoặc Nager.Date API
   */
  HSMC.fetchOnlineHolidays = async function (year, fetchText) {
    year = year || new Date().getFullYear();
    fetchText = fetchText || (typeof fetch !== "undefined" ? async function (u) {
      var r = await fetch(u);
      return r.ok ? r.text() : null;
    } : null);

    if (!fetchText) return [];

    // Ưu tiên 1: Google Calendar Vietnam Holidays ICS feed
    try {
      var icsData = await fetchText(HSMC.GOOGLE_HOLIDAYS_ICS_URL);
      if (icsData && icsData.includes("BEGIN:VCALENDAR")) {
        var icsList = HSMC.parseIcsHolidays(icsData, year);
        if (icsList.length > 0) {
          return { source: "google", holidays: icsList };
        }
      }
    } catch (e1) {
      console.warn("Google Calendar holidays fetch failed, trying Nager.Date...", e1);
    }

    // Ưu tiên 2: Nager.Date API
    try {
      var nagerUrl = HSMC.NAGER_HOLIDAYS_API_URL + "/" + year + "/VN";
      var jsonText = await fetchText(nagerUrl);
      if (jsonText) {
        var parsed = JSON.parse(jsonText);
        if (Array.isArray(parsed) && parsed.length > 0) {
          var nagerList = parsed.map(function (item) {
            var parts = item.date.split("-");
            return {
              date: parts[2] + "/" + parts[1] + "/" + parts[0],
              isoDate: item.date,
              name: item.localName || item.name,
              year: year
            };
          });
          return { source: "nager", holidays: nagerList };
        }
      }
    } catch (e2) {
      console.warn("Nager.Date holidays fetch failed:", e2);
    }

    return { source: "none", holidays: [] };
  };

  function dayKey(d) {
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  /**
   * Đọc danh sách ngày nghỉ: gộp cả ngày lễ tự động (autoHolidays) và ngày điều chỉnh thủ công (text).
   * Mỗi mục thủ công là DD/MM/YYYY hoặc khoảng DD/MM/YYYY-DD/MM/YYYY.
   */
  HSMC.parseHolidayList = function (text, autoHolidays) {
    const set = new Set();

    // 1. Gộp danh sách ngày lễ tự động từ API/Google Calendar (nếu có)
    if (Array.isArray(autoHolidays)) {
      autoHolidays.forEach(function (h) {
        if (!h) return;
        var name = typeof h === "object" ? (h.name || "") : "";
        if (name && !HSMC.isOfficialVietnamHoliday(name)) return;
        var dateStr = typeof h === "string" ? h : (h.date || h.isoDate || "");
        var dt = HSMC.parseCustomDate(dateStr);
        if (dt) set.add(dayKey(dt));
      });
    }

    // 2. Gộp danh sách bổ sung / điều chỉnh thủ công
    if (text) {
      String(text)
        .split(/[\n,;]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .forEach((token) => {
          const parts = token.split(/\s*(?:-|–|đến)\s*(?=\d{1,2}\/)/);
          const a = HSMC.parseCustomDate(parts[0]);
          const b = parts[1] ? HSMC.parseCustomDate(parts[1]) : a;
          if (!a || !b) return;
          const from = a <= b ? a : b;
          const to = a <= b ? b : a;
          const cur = new Date(from.getFullYear(), from.getMonth(), from.getDate());
          let guard = 0;
          while (cur <= to && guard < 400) {
            set.add(dayKey(cur));
            cur.setDate(cur.getDate() + 1);
            guard++;
          }
        });
    }
    return set;
  };

  function isFixedHoliday(date) {
    const m = date.getMonth();
    const d = date.getDate();
    return (m === 0 && d === 1) || (m === 3 && d === 30) || (m === 4 && d === 1) || (m === 8 && d === 2);
  }

  HSMC.isNonWorkingDay = function (date, holidaySet) {
    const dow = date.getDay();
    if (dow === 0 || dow === 6) return true;
    if (isFixedHoliday(date)) return true;
    return !!(holidaySet && holidaySet.has(dayKey(date)));
  };

  function workingMinutesInDay(date, fromMin, toMin, holidaySet) {
    if (HSMC.isNonWorkingDay(date, holidaySet)) return 0;
    if (toMin <= fromMin) return 0;
    // Khung giờ hành chính: sáng 07:30–11:30 (450–690), chiều 13:00–17:00 (780–1020) = 480 phút/ngày
    const mStart = Math.max(450, fromMin);
    const mEnd = Math.min(690, toMin);
    let mins = mEnd > mStart ? (mEnd - mStart) : 0;
    const aStart = Math.max(780, fromMin);
    const aEnd = Math.min(1020, toMin);
    if (aEnd > aStart) mins += (aEnd - aStart);
    return mins;
  }

  /**
   * Tính chính xác số phút làm việc hành chính giữa 2 mốc thời gian (có xét giờ:phút:giây, T7/CN và ngày lễ).
   * 1 ngày làm việc = 480 phút (07:30–11:30, 13:00–17:00). Kết quả âm nếu endDate < startDate.
   */
  HSMC.calculateWorkingMinutes = function (startDate, endDate, holidaySet) {
    if (!startDate || !endDate) return 0;
    if (startDate.getTime() === endDate.getTime()) return 0;

    const isReverse = startDate.getTime() > endDate.getTime();
    const tStart = isReverse ? endDate : startDate;
    const tEnd = isReverse ? startDate : endDate;

    const dStart = new Date(tStart.getFullYear(), tStart.getMonth(), tStart.getDate());
    const dEnd = new Date(tEnd.getFullYear(), tEnd.getMonth(), tEnd.getDate());

    const startMin = tStart.getHours() * 60 + tStart.getMinutes() + tStart.getSeconds() / 60;
    const endMin = tEnd.getHours() * 60 + tEnd.getMinutes() + tEnd.getSeconds() / 60;

    if (dStart.getTime() === dEnd.getTime()) {
      const mins = workingMinutesInDay(dStart, startMin, endMin, holidaySet);
      return isReverse ? -mins : mins;
    }

    let totalMins = workingMinutesInDay(dStart, startMin, 1020, holidaySet);

    const cur = new Date(dStart);
    cur.setDate(cur.getDate() + 1);
    let guard = 0;
    while (cur.getTime() < dEnd.getTime() && guard < 3700) {
      if (!HSMC.isNonWorkingDay(cur, holidaySet)) totalMins += 480;
      cur.setDate(cur.getDate() + 1);
      guard++;
    }

    totalMins += workingMinutesInDay(dEnd, 450, endMin, holidaySet);
    return isReverse ? -totalMins : totalMins;
  };

  /**
   * Số ngày làm việc chính xác giữa 2 mốc thời gian (480 phút = 1 ngày làm việc).
   * Kết quả âm nếu endDate < startDate.
   */
  HSMC.calculateWorkingDays = function (startDate, endDate, holidaySet) {
    return HSMC.calculateWorkingMinutes(startDate, endDate, holidaySet) / 480;
  };

  function fmtNumTrimVN(num, decimals) {
    const n = Number(num);
    if (isNaN(n)) return "";
    const fixed = decimals > 0 ? n.toFixed(decimals).replace(/\.?0+$/, "") : String(Math.round(n));
    return fixed.replace(".", ",");
  }

  /**
   * Định dạng khoảng thời gian thực tế (phút) sang tiếng Việt chính xác (ưu tiên giờ/phút khi < 2 ngày).
   */
  HSMC.formatMinutesVN = function (absMinutes) {
    const abs = Math.abs(Number(absMinutes) || 0);
    const totalMins = Math.round(abs);
    if (abs > 0 && totalMins === 0) return "dưới 1 phút";
    if (totalMins < 60) return `${totalMins} phút`;
    if (totalMins < 1440) {
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      return m > 0 ? `${h} giờ ${m} phút` : `${h} giờ`;
    }
    const d = Math.floor(totalMins / 1440);
    const remH = Math.floor((totalMins % 1440) / 60);
    const remM = totalMins % 60;
    if (d < 2) {
      if (remH > 0) return `${d} ngày ${remH} giờ`;
      if (remM > 0) return `${d} ngày ${remM} phút`;
      return `${d} ngày`;
    }
    return `${d} ngày`;
  };

  /**
   * Định dạng khoảng thời gian làm việc hành chính (480 phút = 1 ngày làm việc) sang tiếng Việt chính xác.
   */
  HSMC.formatWorkingMinutesVN = function (absWorkMinutes) {
    const abs = Math.abs(Number(absWorkMinutes) || 0);
    const totalMins = Math.round(abs);
    if (abs > 0 && totalMins === 0) return "dưới 1 phút làm việc";
    if (totalMins < 60) return `${totalMins} phút làm việc`;
    if (totalMins < 480) {
      const h = Math.floor(totalMins / 60);
      const m = totalMins % 60;
      return m > 0 ? `${h} giờ ${m} phút làm việc` : `${h} giờ làm việc`;
    }
    const d = Math.floor(totalMins / 480);
    const rem = totalMins % 480;
    const remH = Math.floor(rem / 60);
    const remM = rem % 60;
    if (d < 2) {
      if (remH > 0) return `${d} ngày ${remH} giờ làm việc`;
      if (remM > 0) return `${d} ngày ${remM} phút làm việc`;
      return `${d} ngày làm việc`;
    }
    return `${fmtNumTrimVN(totalMins / 480, 1)} ngày làm việc`;
  };

  /**
   * Tính thời gian còn lại / quá hạn trực tiếp theo thời điểm hiện tại so với mốc "Hẹn trả".
   * Khi cận hạn (< 1 ngày) hoặc mới quá hạn (< 2 ngày) luôn hiển thị chính xác theo giờ, phút.
   */
  HSMC.formatDeadlineDisplay = function (item, now, holidaySet) {
    now = now || new Date();
    const preferMDY = !!(item && item.dateOrder === "MDY");
    const dtEnd = item && item.ngayHenTra ? HSMC.parseCustomDate(item.ngayHenTra, 23, 59, 59, preferMDY) : null;
    const hasEndTime = !!(item && HSMC.hasTimeComponent(item.ngayHenTra));
    if (!dtEnd) {
      return { text: "Chưa có hạn", sub: "", tone: "muted", isOverdue: false, isNear: false, diffMs: null };
    }

    const isWorking = item.calcMethod === "Ngày làm việc";
    const unitStr = isWorking ? "ngày làm việc" : "ngày";
    const diffMs = dtEnd.getTime() - now.getTime();
    const diffMins = diffMs / 60000;
    const calDayDiff = Math.round((dateOnly(dtEnd).getTime() - dateOnly(now).getTime()) / 86400000);
    const timeStr = hasEndTime
      ? `${String(dtEnd.getHours()).padStart(2, "0")}:${String(dtEnd.getMinutes()).padStart(2, "0")}`
      : "";
    const dayLabel = calDayDiff === 0 ? "hôm nay" : calDayDiff === 1 ? "ngày mai" : calDayDiff === -1 ? "hôm qua" : "";
    const deadlineHint = hasEndTime ? `hạn ${timeStr}${dayLabel ? " " + dayLabel : ""}` : "";

    const totalDays = item.totalDays;
    const hasTotal = totalDays !== null && totalDays !== undefined && totalDays > 0;
    const totalLabel = hasTotal
      ? fmtNumTrimVN(totalDays, 1)
      : (item.totalMinutes > 0 ? HSMC.formatMinutesVN(item.totalMinutes) : "");
    const pctStr =
      item.remainingPercent !== null && item.remainingPercent !== undefined && item.remainingPercent !== ""
        ? String(item.remainingPercent).replace(".", ",") + "%"
        : "";

    const isPastExact = hasEndTime ? diffMs <= 0 : calDayDiff < 0;
    const isDueTodayDateOnly = !hasEndTime && calDayDiff === 0;
    const isStatusOverdue = item.alertStatus === "HẾT HẠN" || item.formulaStatus === "Hết hạn";
    const isNear =
      !isPastExact &&
      !isDueTodayDateOnly &&
      !isStatusOverdue &&
      (item.alertStatus === "SẮP HẾT HẠN" || item.formulaStatus === "Sắp hết hạn" || (hasEndTime && diffMins < 1440));

    // 1. Đã vượt qua mốc Hẹn trả thực tế
    if (isPastExact) {
      const absMins = Math.abs(diffMins);
      if (hasEndTime && absMins < 2880) {
        const subParts = [];
        if (deadlineHint && (calDayDiff === 0 || calDayDiff === -1)) subParts.push(deadlineHint);
        if (hasTotal) subParts.push(`Tổng: ${totalLabel} ${unitStr} · 0%`);
        else if (totalLabel) subParts.push(`Quy trình: ${totalLabel}`);
        return {
          text: `🔴 Quá hạn ${HSMC.formatMinutesVN(absMins)}`,
          sub: subParts.length ? `(${subParts.join(" · ")})` : "",
          tone: "danger",
          isOverdue: true,
          isNear: false,
          diffMs
        };
      }
      let overText;
      if (isWorking) {
        const workOverMins = holidaySet
          ? Math.abs(HSMC.calculateWorkingMinutes(now, dtEnd, holidaySet))
          : Math.abs((item.remainingDays || 0) * 480);
        overText = workOverMins > 0
          ? `🔴 Quá hạn ${HSMC.formatWorkingMinutesVN(workOverMins)}`
          : `🔴 Quá hạn ${Math.max(1, Math.abs(calDayDiff))} ngày`;
      } else {
        const overDays = hasEndTime ? Math.max(1, Math.floor(absMins / 1440)) : Math.max(1, Math.abs(calDayDiff));
        overText = `🔴 Quá hạn ${overDays} ngày`;
      }
      return {
        text: overText,
        sub: hasTotal ? `(Tổng: ${totalLabel} ${unitStr} · 0%)` : "",
        tone: "danger",
        isOverdue: true,
        isNear: false,
        diffMs
      };
    }

    // 2. Đến hạn trong hôm nay nhưng chưa qua giờ Hẹn trả
    if (hasEndTime && diffMs > 0 && calDayDiff === 0) {
      if (isStatusOverdue) {
        const subParts = [`hạn ${timeStr}`];
        if (hasTotal) subParts.push(`0/${totalLabel} ${unitStr} · 0%`);
        return {
          text: `🔴 Hết hạn hôm nay · còn ${HSMC.formatMinutesVN(diffMins)}`,
          sub: `(${subParts.join(" · ")})`,
          tone: "danger",
          isOverdue: true,
          isNear: false,
          diffMs
        };
      }
      const workMins = holidaySet
        ? HSMC.calculateWorkingMinutes(now, dtEnd, holidaySet)
        : (item.remainingWorkingMinutes !== undefined ? item.remainingWorkingMinutes : (item.remainingDays || 0) * 480);
      if (isWorking && workMins > 0) {
        return {
          text: `Còn ${HSMC.formatWorkingMinutesVN(workMins)}`,
          sub: `(thực tế còn ${HSMC.formatMinutesVN(diffMins)} · hạn ${timeStr} hôm nay)`,
          tone: "warning",
          isOverdue: false,
          isNear: true,
          diffMs
        };
      }
      return {
        text: `Còn ${HSMC.formatMinutesVN(diffMins)}`,
        sub: `(hạn ${timeStr} hôm nay)`,
        tone: "warning",
        isOverdue: false,
        isNear: true,
        diffMs
      };
    }

    // 3. Cột G chỉ có ngày (không có giờ) và rơi đúng hôm nay
    if (isDueTodayDateOnly) {
      return {
        text: "🔴 Hết hạn hôm nay",
        sub: hasTotal ? `(0/${totalLabel} ${unitStr} · 0%)` : "",
        tone: "danger",
        isOverdue: true,
        isNear: false,
        diffMs
      };
    }

    // 4. Còn hạn ở các ngày tiếp theo (calDayDiff >= 1)
    if (isWorking) {
      const workMins = holidaySet
        ? HSMC.calculateWorkingMinutes(now, dtEnd, holidaySet)
        : (item.remainingWorkingMinutes !== undefined ? item.remainingWorkingMinutes : (item.remainingDays || 0) * 480);
      const liveWorkPct = hasTotal
        ? Math.max(0, Math.min(100, (workMins / (totalDays * 480)) * 100)).toFixed(1).replace(".", ",") + "%"
        : pctStr;
      if (workMins < 480 || (hasEndTime && diffMins < 1440)) {
        const subParts = [];
        if (workMins > 0 && hasEndTime) subParts.push(`thực tế ${HSMC.formatMinutesVN(diffMins)}`);
        if (deadlineHint) subParts.push(deadlineHint);
        if (hasTotal && liveWorkPct) subParts.push(`Tổng: ${totalLabel} ${unitStr} · ${liveWorkPct}`);
        return {
          text: workMins > 0 ? `Còn ${HSMC.formatWorkingMinutesVN(workMins)}` : `Còn ${HSMC.formatMinutesVN(diffMins)}`,
          sub: subParts.length ? `(${subParts.join(" · ")})` : "",
          tone: isNear || workMins < 480 ? "warning" : "",
          isOverdue: false,
          isNear: isNear || workMins < 480,
          diffMs
        };
      }
      const remD = fmtNumTrimVN(workMins / 480, 1);
      return {
        text: hasTotal && liveWorkPct ? `Còn ${remD}/${totalLabel} ${unitStr} · ${liveWorkPct}` : `Còn ${remD} ${unitStr}`,
        sub: "",
        tone: isNear ? "warning" : "",
        isOverdue: false,
        isNear,
        diffMs
      };
    }

    // Chế độ Ngày tự nhiên: nếu còn < 24 giờ (VD hạn sáng mai) -> hiển thị chính xác giờ & phút
    const liveCalPct = hasTotal
      ? Math.max(0, Math.min(100, (calDayDiff / totalDays) * 100)).toFixed(1).replace(".", ",") + "%"
      : pctStr;
    if (hasEndTime && diffMins < 1440) {
      const subParts = [deadlineHint];
      if (hasTotal && liveCalPct) subParts.push(`${fmtNumTrimVN(calDayDiff, 1)}/${totalLabel} ngày · ${liveCalPct}`);
      return {
        text: `Còn ${HSMC.formatMinutesVN(diffMins)}`,
        sub: `(${subParts.join(" · ")})`,
        tone: isNear ? "warning" : "",
        isOverdue: false,
        isNear,
        diffMs
      };
    }
    if (hasEndTime && diffMins < 2880) {
      return {
        text: hasTotal && liveCalPct
          ? `Còn ${fmtNumTrimVN(calDayDiff, 1)}/${totalLabel} ngày · ${liveCalPct}`
          : `Còn ${fmtNumTrimVN(calDayDiff, 1)} ngày`,
        sub: `(còn ${HSMC.formatMinutesVN(diffMins)})`,
        tone: isNear ? "warning" : "",
        isOverdue: false,
        isNear,
        diffMs
      };
    }
    return {
      text: hasTotal && liveCalPct
        ? `Còn ${fmtNumTrimVN(calDayDiff, 1)}/${totalLabel} ngày · ${liveCalPct}`
        : `Còn ${fmtNumTrimVN(calDayDiff, 1)} ngày`,
      sub: "",
      tone: isNear ? "warning" : "",
      isOverdue: false,
      isNear,
      diffMs
    };
  };

  HSMC.formatDateTimeVN = function (iso) {
    if (!iso) return "---";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
  };

  // ---------------------------------------------------------------
  // GOOGLE SHEET
  // ---------------------------------------------------------------
  HSMC.getSheetId = function (url) {
    if (!url) return null;
    const m = String(url).trim().match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/i);
    return m ? m[1] : null;
  };

  HSMC.isValidSheetUrl = function (url) {
    return !!HSMC.getSheetId(String(url || "").trim());
  };

  HSMC.buildCandidateUrls = function (url) {
    const sheetId = HSMC.getSheetId(url);
    if (!sheetId) return [];
    const base = `https://docs.google.com/spreadsheets/d/${sheetId}`;
    const gidMatch = String(url).match(/[?&#]gid=(\d+)/);
    const sheetParam = encodeURIComponent(HSMC.SHEET_NAME);

    const list = [
      `${base}/gviz/tq?tqx=out:csv&sheet=${sheetParam}`,
      `${base}/export?format=csv&sheet=${sheetParam}`
    ];
    if (gidMatch) {
      list.push(`${base}/export?format=csv&gid=${gidMatch[1]}`);
      list.push(`${base}/gviz/tq?tqx=out:csv&gid=${gidMatch[1]}`);
    }
    list.push(`${base}/export?format=csv`);
    list.push(`${base}/gviz/tq?tqx=out:csv`);
    return Array.from(new Set(list));
  };

  function looksLikeDossierHeader(headerRow) {
    const h = (headerRow || []).join(" ").toLowerCase();
    return (
      h.includes("mã hồ sơ") ||
      h.includes("ma ho so") ||
      h.includes("thủ tục") ||
      h.includes("lĩnh vực") ||
      h.includes("tiếp nhận") ||
      h.includes("hẹn trả") ||
      h.includes("trạng thái")
    );
  }


  /**
   * Giải mã các ký tự escape trong JavaScript / JSON string (\xXX, \uXXXX, \n, \", v.v.)
   */
  HSMC.decodeJsEscapes = function (str) {
    if (!str) return "";
    return String(str)
      .replace(/\\x([0-9A-Fa-f]{2})/g, function (_, hex) { return String.fromCharCode(parseInt(hex, 16)); })
      .replace(/\\u([0-9A-Fa-f]{4})/g, function (_, hex) { return String.fromCharCode(parseInt(hex, 16)); })
      .replace(/\\(["'\\\/bfnrt])/g, function (_, ch) {
        switch (ch) {
          case "b": return "\b";
          case "f": return "\f";
          case "n": return "\n";
          case "r": return "\r";
          case "t": return "\t";
          default: return ch;
        }
      });
  };

  HSMC._sheetGidMap = {};
  HSMC._sheetGidMapById = {};
  HSMC._sheetHiddenMapById = {};

  /**
   * Trích xuất danh sách tên Sheet từ HTML của bảng tính Google Sheets (/htmlview hoặc /edit).
   * Tự động decode hex/unicode, nhận diện gids (kể cả tab ẩn trong /edit bootstrap 21350203).
   */
  HSMC.parseSheetNamesFromHtml = function (html, sheetId) {
    if (!html || typeof html !== "string") return [];
    var names = [];
    var seen = new Map(); // lower -> canonical name
    var targetGidMap = sheetId
      ? (HSMC._sheetGidMapById[sheetId] = HSMC._sheetGidMapById[sheetId] || {})
      : HSMC._sheetGidMap;
    var targetHiddenMap = sheetId
      ? (HSMC._sheetHiddenMapById[sheetId] = HSMC._sheetHiddenMapById[sheetId] || {})
      : null;

    var addName = function (raw, gid, isHidden) {
      if (!raw) return;
      var name = HSMC.decodeJsEscapes(String(raw).trim()
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim());
      if (!name || name.length > 100) return;
      if (name.startsWith("http://") || name.startsWith("https://") || name.includes("google.com")) return;
      if (/^[a-f0-9]{24,}$/i.test(name)) return;
      if (["name", "id", "width", "height", "type", "true", "false", "null", "undefined"].includes(name.toLowerCase())) return;

      var lower = name.toLowerCase();
      if (!seen.has(lower)) {
        seen.set(lower, name);
        names.push(name);
        if (gid) {
          targetGidMap[name] = String(gid);
          HSMC._sheetGidMap[name] = String(gid);
        }
        if (targetHiddenMap && typeof isHidden === "boolean") {
          targetHiddenMap[name] = isHidden;
        }
      } else {
        var existingName = seen.get(lower);
        if (gid && !targetGidMap[existingName]) {
          targetGidMap[existingName] = String(gid);
          HSMC._sheetGidMap[existingName] = String(gid);
        }
        if (gid && !targetGidMap[name]) {
          targetGidMap[name] = String(gid);
        }
        if (targetHiddenMap && typeof isHidden === "boolean") {
          targetHiddenMap[existingName] = isHidden;
        }
      }
    };

    // 1. Google Sheets htmlview JS: items.push({name: "...", pageUrl: "...", gid: "..."})
    var pushRegex = /items\.push\(\s*\{([^}]+)\}\s*\)/g;
    var pm;
    while ((pm = pushRegex.exec(html)) !== null) {
      var block = pm[1];
      var n = block.match(/name:\s*["']((?:\\.|[^"'\\])+)["']/);
      var g = block.match(/gid:\s*["']?(\d+)["']?/);
      if (n) addName(n[1], g ? g[1] : null, false);
    }

    // 1b. Google Sheets /edit bootstrap: [21350203,"[idx,0,\"gid\",[{\"1\":[[0,0,\"title\"],[{\"1\":6,\"2\":0,\"9\":hiddenFlag}]...
    // Dùng JSON.parse hai lớp để xử lý đúng tên tab có dấu ngoặc kép \", ký tự unicode \u0026 và khoảng trắng tùy ý.
    var bootStartRegex = /\[21350203,\s*"((?:\\.|[^"\\])*)"/g;
    var bm;
    while ((bm = bootStartRegex.exec(html)) !== null) {
      try {
        var outerStr = JSON.parse('"' + bm[1] + '"');
        var inner = JSON.parse(outerStr);
        if (Array.isArray(inner) && inner.length >= 4 && (typeof inner[2] === "string" || typeof inner[2] === "number")) {
          var bGid = String(inner[2]);
          var metaArr = inner[3];
          var bTitle = "";
          var bHidden = undefined;
          if (Array.isArray(metaArr)) {
            for (var mi = 0; mi < metaArr.length; mi++) {
              var entry = metaArr[mi];
              if (entry && typeof entry === "object" && Array.isArray(entry["1"])) {
                var innerList = entry["1"];
                for (var li = 0; li < innerList.length; li++) {
                  var row = innerList[li];
                  if (Array.isArray(row) && row.length >= 3 && row[0] === 0 && row[1] === 0 && typeof row[2] === "string") {
                    bTitle = row[2];
                  } else if (Array.isArray(row) && row[0] && typeof row[0] === "object" && row[0]["1"] === 6 && row[0]["9"] !== undefined) {
                    bHidden = Number(row[0]["9"]) === 1;
                  }
                }
              }
            }
          }
          if (bTitle) addName(bTitle, bGid, bHidden);
        }
      } catch (e) {
        // Fallback regex khi payload rút gọn hoặc bị cắt
        var fm = bm[1].match(/^\[\d+,\s*\d+,\s*\\"(\d+)\\",\s*\[\s*{\s*\\"1\\":\s*\[\[\s*0,\s*0,\s*\\"((?:\\\\|[^"\\])+)\\"/);
        if (fm) {
          var tail = bm[1].slice(0, 260);
          var hm = tail.match(/\\"1\\":6,\\"2\\":0,\\"9\\":(\d+)/);
          addName(fm[2].replace(/\\"/g, '"'), fm[1], hm ? hm[1] === "1" : undefined);
        }
      }
    }

    // 2. Google Sheets edit DOM tabs: docs-sheet-tab-caption hoặc docs-sheet-tab-name
    var captionRegex = /(?:docs-sheet-tab-caption|docs-sheet-tab-name)[^>]*>([^<]+)<\/div>/gi;
    var cm;
    while ((cm = captionRegex.exec(html)) !== null) {
      addName(cm[1], null);
    }

    // 3. Fallback: sheet-button-XXX <a>...</a> in htmlview DOM
    var menuRegex = /<li[^>]+id=["']sheet-button-[^"']+["'][^>]*>\s*<a[^>]*>([^<]+)<\/a>/gi;
    var mm;
    while ((mm = menuRegex.exec(html)) !== null) {
      addName(mm[1], null);
    }

    // 4. Tab aria-label hoặc tab captions
    var ariaRegex = /class=["'][^"']*docs-sheet-tab[^"']*["'][^>]*aria-label=["']([^"']+)["']/gi;
    var am;
    while ((am = ariaRegex.exec(html)) !== null) {
      addName(am[1], null);
    }

    // 5. Fallback cuối cùng: chỉ dùng JSON key lỏng nếu cả 4 cách chuẩn trên đều không ra kết quả
    // (tránh lấy nhầm "title"/"name" của biểu đồ, menu, cấu hình Google Sheets)
    if (names.length === 0) {
      var jsonRegex = /"(?:sheetName|sheet_name)":\s*"((?:\\.|[^"\\])+)"/gi;
      var jm;
      while ((jm = jsonRegex.exec(html)) !== null) {
        addName(jm[1], null);
      }
    }

    return names;
  };

  /**
   * Quét danh sách các Sheet có trong file Google Sheets.
   * Kết hợp cả /htmlview và /edit để lấy đầy đủ cả tab ẩn lẫn gid chính xác.
   */
  HSMC.fetchSheetNames = async function (url, fetchText) {
    if (!url || !String(url).trim()) return [];
    var sheetId = HSMC.getSheetId(url);
    if (!sheetId) return [];

    var candidates = [
      "https://docs.google.com/spreadsheets/d/" + sheetId + "/htmlview",
      "https://docs.google.com/spreadsheets/d/" + sheetId + "/edit"
    ];

    var allNames = [];
    var seen = new Set();
    var permissionDenied = false;
    var networkError = false;
    var anyHtmlOk = false;

    for (var i = 0; i < candidates.length; i++) {
      try {
        var html = await fetchText(candidates[i]);
        if (html && typeof html === "string" && html.length > 50) {
          anyHtmlOk = true;
          var names = HSMC.parseSheetNamesFromHtml(html, sheetId);
          names.forEach(function (n) {
            var lower = n.toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              allNames.push(n);
            }
          });
        }
      } catch (e) {
        if (e && e.code === "PERMISSION_DENIED") permissionDenied = true;
        else networkError = true;
      }
    }
    var hiddenMap = (HSMC._sheetHiddenMapById && HSMC._sheetHiddenMapById[sheetId]) || {};
    allNames.hiddenSheets = allNames.filter(function (n) { return !!hiddenMap[n]; });
    allNames.permissionDenied = !anyHtmlOk && permissionDenied;
    allNames.networkError = !anyHtmlOk && networkError;
    return allNames;
  };

  /**
   * Tạo danh sách URLs ứng viên tải CSV cho 1 sheet cụ thể (hỗ trợ cả &sheet= và &gid=)
   */
  HSMC.buildSheetUrls = function (url, sheetName, optGid) {
    var sheetId = HSMC.getSheetId(url);
    if (!sheetId) return [];
    var base = "https://docs.google.com/spreadsheets/d/" + sheetId;
    var name = sheetName ? String(sheetName).trim() : HSMC.SHEET_NAME;
    var sheetParam = encodeURIComponent(name);

    var gidMap = (HSMC._sheetGidMapById && HSMC._sheetGidMapById[sheetId]) || HSMC._sheetGidMap;
    var gid = optGid || (gidMap && gidMap[name]);

    var list = [
      base + "/gviz/tq?tqx=out:csv&sheet=" + sheetParam,
      base + "/export?format=csv&sheet=" + sheetParam
    ];

    if (gid) {
      list.unshift(base + "/gviz/tq?tqx=out:csv&gid=" + gid);
      list.unshift(base + "/export?format=csv&gid=" + gid);
    }

    if (!sheetName || name === HSMC.SHEET_NAME) {
      var gidMatch = String(url).match(/[?&#]gid=(\d+)/);
      if (gidMatch) {
        list.push(base + "/export?format=csv&gid=" + gidMatch[1]);
        list.push(base + "/gviz/tq?tqx=out:csv&gid=" + gidMatch[1]);
      }
      list.push(base + "/export?format=csv");
      list.push(base + "/gviz/tq?tqx=out:csv");
    }
    return Array.from(new Set(list));
  };

  /**
   * Tải CSV của 1 sheet cụ thể theo tên sheet
   */
  HSMC.fetchSingleSheetCSV = async function (url, sheetName, fetchText) {
    if (!url || !String(url).trim()) throw new Error("Chưa nhập đường link Google Sheet.");
    if (!HSMC.isValidSheetUrl(url)) {
      throw new Error("Đường link Google Sheet không hợp lệ. Link phải có dạng https://docs.google.com/spreadsheets/d/.../edit");
    }

    var sheetId = HSMC.getSheetId(url);
    var name = sheetName ? String(sheetName).trim() : HSMC.SHEET_NAME;
    var findMapped = function (target) {
      var gidMap = (HSMC._sheetGidMapById && sheetId && HSMC._sheetGidMapById[sheetId]) || null;
      if (!gidMap) return null;
      if (gidMap[target]) return { name: target, gid: gidMap[target] };
      var normTarget = normalizeViText(target);
      var keys = Object.keys(gidMap);
      for (var k = 0; k < keys.length; k++) {
        if (normalizeViText(keys[k]) === normTarget) return { name: keys[k], gid: gidMap[keys[k]] };
      }
      return null;
    };

    var mapped = findMapped(name);
    var knownMap = (HSMC._sheetGidMapById && sheetId && HSMC._sheetGidMapById[sheetId]) || null;
    if (!mapped && (!knownMap || Object.keys(knownMap).length === 0)) {
      try {
        await HSMC.fetchSheetNames(url, fetchText);
        mapped = findMapped(name);
        knownMap = (HSMC._sheetGidMapById && sheetId && HSMC._sheetGidMapById[sheetId]) || null;
      } catch (e) {}
    }

    // Nếu đã đọc được danh sách tab thật có gid nhưng tab yêu cầu không tồn tại -> trả null
    // (tránh Google Sheets âm thầm trả lại dữ liệu Sheet 1 khi gọi &sheet= sai tên)
    if (!mapped && knownMap && Object.keys(knownMap).length > 0) {
      if (normalizeViText(name) !== normalizeViText(HSMC.SHEET_NAME)) {
        return null;
      }
    }

    var candidates;
    if (mapped && mapped.gid) {
      var base = "https://docs.google.com/spreadsheets/d/" + sheetId;
      candidates = [
        base + "/export?format=csv&gid=" + mapped.gid,
        base + "/gviz/tq?tqx=out:csv&gid=" + mapped.gid
      ];
    } else {
      candidates = HSMC.buildSheetUrls(url, name);
    }
    var bestCsv = "";
    var permissionDenied = false;
    var permissionMessage = "";
    var networkErrors = 0;

    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      var text = null;
      try {
        text = await fetchText(candidate);
      } catch (e) {
        if (e && e.code === "PERMISSION_DENIED") {
          permissionDenied = true;
          if (e.message) permissionMessage = e.message;
        } else {
          networkErrors++;
        }
        text = null;
      }
      if (!text || !text.trim()) continue;

      var trimmed = text.trim();
      if (/^<!DOCTYPE/i.test(trimmed) || /^<html/i.test(trimmed) || trimmed.includes("accounts.google.com")) {
        permissionDenied = true;
        continue;
      }
      if (trimmed.includes("google.visualization.Query.setResponse") && trimmed.includes('"status":"error"')) continue;

      var rows = HSMC.parseFullCSV(text);
      if (rows.length >= 2) {
        if (looksLikeDossierHeader(rows[0])) return text;
        if (!bestCsv && rows[0].length >= 10) bestCsv = text;
      } else if (rows.length === 1 && !bestCsv) {
        bestCsv = text;
      }
    }

    if (bestCsv) return bestCsv;
    if (permissionDenied) {
      var err = new Error(permissionMessage || "Google yêu cầu đăng nhập để xem bảng tính. Hãy mở Google Sheet → Chia sẻ → 'Bất kỳ ai có đường liên kết' quyền 'Người xem'.");
      err.code = "PERMISSION_DENIED";
      throw err;
    }
    if (networkErrors === candidates.length) {
      throw new Error("Không kết nối được tới Google Sheets để tải trang tính '" + name + "'.");
    }
    return null;
  };

  /**
   * Tải CSV nhiều sheet theo danh sách tên sheet
   */
  HSMC.fetchMultipleSheetsCSV = async function (url, sheetNames, fetchText) {
    var list = Array.isArray(sheetNames) && sheetNames.length > 0 ? sheetNames : [HSMC.SHEET_NAME];
    var results = [];
    var errors = [];
    var emptySheets = [];

    for (var i = 0; i < list.length; i++) {
      var cleanName = String(list[i]).trim();
      if (!cleanName) continue;
      try {
        var csv = await HSMC.fetchSingleSheetCSV(url, cleanName, fetchText);
        if (csv) {
          var rows = HSMC.parseFullCSV(csv);
          if (rows && rows.length > 0) {
            results.push({ sheetName: cleanName, csvText: csv, rows: rows });
          } else {
            emptySheets.push(cleanName);
          }
        } else {
          emptySheets.push(cleanName);
        }
      } catch (err) {
        errors.push(cleanName + ": " + err.message);
      }
    }

    if (results.length === 0) {
      if (errors.length > 0) {
        throw new Error("Không thể đọc dữ liệu từ các sheet đã chọn. Chi tiết:\n" + errors.join("\n"));
      }
      throw new Error("Không thể tải dữ liệu từ bất kỳ trang tính nào trong danh sách (" + list.join(", ") + ").");
    }
    results.errors = errors;
    results.emptySheets = emptySheets;
    return results;
  };

  /**
   * Tải CSV trang tính 'Nhập DL'.
   * @param {string} url Link Google Sheet
   * @param {(u: string) => Promise<string|null>} fetchText Hàm tải nội dung (trả null nếu lỗi HTTP)
   */
  HSMC.fetchSheetCSV = async function (url, fetchText) {
    if (!url || !String(url).trim()) throw new Error("Chưa nhập đường link Google Sheet.");
    if (!HSMC.isValidSheetUrl(url)) {
      throw new Error("Đường link Google Sheet không hợp lệ. Link phải có dạng https://docs.google.com/spreadsheets/d/.../edit");
    }

    let bestCsv = "";
    let permissionDenied = false;
    let permissionMessage = "";
    let networkErrors = 0;
    const candidates = HSMC.buildCandidateUrls(url);

    for (const candidate of candidates) {
      let text = null;
      try {
        text = await fetchText(candidate);
      } catch (e) {
        if (e && e.code === "PERMISSION_DENIED") {
          permissionDenied = true;
          if (e.message) permissionMessage = e.message;
        } else {
          networkErrors++;
        }
        text = null;
      }
      if (!text || !text.trim()) continue;

      const trimmed = text.trim();
      if (/^<!DOCTYPE/i.test(trimmed) || /^<html/i.test(trimmed) || trimmed.includes("accounts.google.com")) {
        permissionDenied = true;
        continue;
      }
      if (trimmed.includes("google.visualization.Query.setResponse") && trimmed.includes('"status":"error"')) continue;

      const rows = HSMC.parseFullCSV(text);
      if (rows.length >= 2) {
        if (looksLikeDossierHeader(rows[0])) return text;
        if (!bestCsv && rows[0].length >= 12) bestCsv = text;
      }
    }

    if (bestCsv) return bestCsv;
    if (networkErrors === candidates.length) {
      throw new Error("Không kết nối được tới Google Sheets. Vui lòng kiểm tra kết nối mạng rồi bấm 'Cập nhật'.");
    }
    if (permissionDenied) {
      throw new Error(
        permissionMessage ||
          "Google yêu cầu đăng nhập để xem bảng tính. Hãy mở Google Sheet → Chia sẻ → 'Bất kỳ ai có đường liên kết' quyền 'Người xem' (hoặc đăng nhập đúng tài khoản Google trên trình duyệt khi dùng tiện ích)."
      );
    }
    throw new Error(
      "Không thể đọc dữ liệu từ sheet! Hãy đảm bảo bảng tính có trang tính tên 'Nhập DL' chứa dữ liệu Cột A–L trích xuất từ https://motcuannmt.mae.gov.vn/."
    );
  };

  // ---------------------------------------------------------------
  // PHÂN LOẠI TIẾN ĐỘ HỒ SƠ
  // ---------------------------------------------------------------
  function dateOnly(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  /**
   * Chuẩn hóa cấu hình quy tắc tính hạn (tự nâng cấp một lần từ phiên bản cũ < CALC_VERSION sang mặc định công thức Sheet).
   */
  HSMC.resolveRuleConfig = function (config) {
    config = config || {};
    const hasV4 =
      Number(config.ruleVersion) >= 4 ||
      config.warnPercentMid !== undefined ||
      config.warnPercentLong !== undefined;
    const calcMethod = hasV4
      ? (config.calcMethod === "working_days" ? "working_days" : "calendar_days")
      : HSMC.DEFAULTS.calcMethod;
    const warnPercentMid = HSMC.readWarnPercent(
      hasV4 ? config.warnPercentMid : undefined,
      HSMC.DEFAULTS.warnPercentMid
    );
    const warnPercentLong = HSMC.readWarnPercent(
      hasV4 ? config.warnPercentLong : undefined,
      HSMC.DEFAULTS.warnPercentLong
    );
    return {
      calcMethod,
      isWorkingDays: calcMethod === "working_days",
      warnPercentMid,
      warnPercentLong,
      ruleVersion: HSMC.CALC_VERSION
    };
  };

  function buildEvalContext(config, now) {
    const rule = HSMC.resolveRuleConfig(config);
    return {
      now,
      today: dateOnly(now),
      isWorkingDays: rule.isWorkingDays,
      warnPercentMid: rule.warnPercentMid,
      warnPercentLong: rule.warnPercentLong,
      selectedFields: Array.isArray(config.selectedFields) ? config.selectedFields : [],
      selectedStatuses: Array.isArray(config.selectedStatuses) ? config.selectedStatuses : [],
      holidaySet: HSMC.parseHolidayList(
        config.extraHolidays === undefined ? HSMC.DEFAULT_EXTRA_HOLIDAYS : config.extraHolidays,
        config.autoHolidays
      ),
      enableStepTracking: !!config.enableStepTracking,
      stepDefinitions: Array.isArray(config.stepDefinitions) && config.stepDefinitions.length > 0
        ? config.stepDefinitions
        : null
    };
  }

  function evaluateDossierRecord(raw, ctx) {
    const DAY_MS = 86400000;
    const dateStart = raw._dtStart;
    const dateEnd = raw._dtEnd;
    const dateFinish = raw._dtFinish;
    const isCompleted = raw.isCompleted;

    let status = HSMC.PROGRESS.PROCESSING;
    let totalDays = null;
    let remainingDays = null;
    let remainingRatio = null;
    let remainingMinutes = null;
    let totalMinutes = null;
    let remainingWorkingMinutes = null;
    const hasStartTime = HSMC.hasTimeComponent(raw.ngayTiepNhan);
    const hasEndTime = HSMC.hasTimeComponent(raw.ngayHenTra);

    if (dateEnd) {
      remainingMinutes = Math.round((dateEnd.getTime() - ctx.now.getTime()) / 60000);
      if (dateStart) {
        totalMinutes = Math.round((dateEnd.getTime() - dateStart.getTime()) / 60000);
      }

      if (ctx.isWorkingDays) {
        remainingWorkingMinutes = Math.round(HSMC.calculateWorkingMinutes(ctx.now, dateEnd, ctx.holidaySet));
        remainingDays = remainingWorkingMinutes / 480;
        if (dateStart) {
          let effStart = dateStart;
          if (!hasStartTime) {
            effStart = dateOnly(dateStart).getTime() === dateOnly(dateEnd).getTime()
              ? new Date(dateStart.getFullYear(), dateStart.getMonth(), dateStart.getDate(), 7, 30, 0)
              : new Date(dateStart.getFullYear(), dateStart.getMonth(), dateStart.getDate(), 17, 0, 0);
          }
          totalDays = HSMC.calculateWorkingMinutes(effStart, dateEnd, ctx.holidaySet) / 480;
        }
      } else {
        // Chuẩn công thức Google Sheet: INT(G) - TODAY() và INT(G) - INT(F)
        const endDay = dateOnly(dateEnd);
        remainingDays = Math.round((endDay.getTime() - ctx.today.getTime()) / DAY_MS);
        if (dateStart) {
          const startDay = dateOnly(dateStart);
          totalDays = Math.round((endDay.getTime() - startDay.getTime()) / DAY_MS);
        }
      }

      if (totalDays !== null && totalDays > 0) {
        remainingRatio = remainingDays / totalDays;
      }
    }

    if (isCompleted) {
      if (dateFinish && dateEnd) {
        const fDay = dateOnly(dateFinish).getTime();
        const eDay = dateOnly(dateEnd).getTime();
        if (fDay < eDay) {
          status = HSMC.PROGRESS.DONE_EARLY;
        } else if (dateFinish.getTime() <= dateEnd.getTime()) {
          status = HSMC.PROGRESS.DONE_ONTIME;
        } else {
          status = HSMC.PROGRESS.DONE_LATE;
        }
      } else {
        status = HSMC.PROGRESS.DONE;
      }
    } else if (dateEnd) {
      const monitored = ctx.selectedStatuses.length > 0
        ? ctx.selectedStatuses.includes(raw.trangThaiHoSo)
        : HSMC.isMonitoredStatusByDefault(raw.trangThaiHoSo);

      if (monitored) {
        const endDayTime = dateOnly(dateEnd).getTime();
        const isDueTodayBeforeTime = hasEndTime && endDayTime === ctx.today.getTime() && ctx.now.getTime() < dateEnd.getTime();
        const isOverdue = hasEndTime
          ? (ctx.now.getTime() >= dateEnd.getTime())
          : (ctx.isWorkingDays ? endDayTime <= ctx.today.getTime() : (remainingDays !== null && remainingDays <= 0));

        if (isOverdue) {
          status = HSMC.PROGRESS.OVERDUE;
          if (!ctx.isWorkingDays && remainingDays !== null && remainingDays > 0) {
            remainingDays = 0;
            if (totalDays !== null && totalDays > 0) remainingRatio = 0;
          }
        } else if (isDueTodayBeforeTime) {
          // Cột G có giờ cụ thể và chưa qua giờ hẹn trả trong ngày hôm nay -> Sắp hết hạn (không báo Hết hạn sớm)
          status = HSMC.PROGRESS.NEAR;
        } else if (ctx.isWorkingDays && remainingDays !== null && remainingDays <= 1 + 1e-9) {
          // Chế độ Ngày làm việc: còn <= 1 ngày làm việc (kể cả thủ tục ngắn ngày hoặc hạn trong ngày) -> Sắp hết hạn
          status = HSMC.PROGRESS.NEAR;
        } else if (totalDays !== null && totalDays >= 3 && remainingDays !== null) {
          // Công thức Sheet: 3–15 ngày ≤ warnPercentMid (40%), >15 ngày ≤ warnPercentLong (30%)
          const warnPct = totalDays <= 15 ? ctx.warnPercentMid : ctx.warnPercentLong;
          if (remainingDays * 100 <= totalDays * warnPct + 1e-9) {
            status = HSMC.PROGRESS.NEAR;
          }
        }
      }
    }

    let currentStep = null;
    let delayedStep = null;
    let stepDetails = null;

    if (ctx.enableStepTracking) {
      const steps = ctx.stepDefinitions || HSMC.detectWorkflowSteps(raw._headerRow, raw._mapping);
      stepDetails = [];
      let foundCurrent = false;

      steps.forEach((st) => {
        const dateIdx = HSMC.colLetterToIndex(st.dateCol);
        const deadlineIdx = HSMC.colLetterToIndex(st.deadlineCol);
        const actualText = raw._getVal(dateIdx);
        const deadlineText = raw._getVal(deadlineIdx);
        const dtActual = actualText ? HSMC.parseCustomDate(actualText, 0, 0, 0, !!raw._preferMDY) : null;
        const dtDeadline = deadlineText ? HSMC.parseCustomDate(deadlineText, 23, 59, 59, !!raw._preferMDY) : null;

        let stepStatus = "PENDING";
        let isDelayed = false;

        if (dtActual) {
          if (dtDeadline && dtActual.getTime() > dtDeadline.getTime()) {
            stepStatus = "DELAYED";
            isDelayed = true;
            if (!delayedStep) delayedStep = st.name;
          } else {
            stepStatus = "COMPLETED";
          }
        } else if (!foundCurrent && !isCompleted) {
          foundCurrent = true;
          currentStep = st.name;
          if (dtDeadline && ctx.now.getTime() > dtDeadline.getTime()) {
            stepStatus = "DELAYED";
            isDelayed = true;
            if (!delayedStep) delayedStep = st.name;
          } else {
            stepStatus = "IN_PROGRESS";
          }
        }

        stepDetails.push({
          name: st.name,
          actualDate: actualText,
          deadlineDate: deadlineText,
          status: stepStatus,
          isDelayed
        });
      });

      if (!currentStep) {
        currentStep = isCompleted ? "Đã hoàn thành" : (raw.trangThaiHoSo || "Đang xử lý");
      }
      if (!delayedStep && status === HSMC.PROGRESS.OVERDUE) {
        delayedStep = currentStep;
      }
    }

    const resultRecord = {
      stt: raw.stt,
      maHoSo: raw.maHoSo,
      tenThuTuc: raw.tenThuTuc,
      tenLinhVuc: raw.tenLinhVuc,
      noiDung: raw.noiDung,
      ngayTiepNhan: raw.ngayTiepNhan,
      ngayHenTra: raw.ngayHenTra,
      ngayKetThuc: raw.ngayKetThuc,
      chuHoSo: raw.chuHoSo,
      nguoiNop: raw.nguoiNop,
      soDienThoai: raw.soDienThoai,
      trangThaiHoSo: raw.trangThaiHoSo,
      sheetName: raw.sheetName,
      allSourceSheets: raw.allSourceSheets,
      formulaStatus: status,
      hasDeadline: !!dateEnd,
      remainingDays: remainingDays === null ? null : Math.round(remainingDays * 100) / 100,
      totalDays: totalDays === null ? null : Math.round(totalDays * 100) / 100,
      remainingMinutes,
      totalMinutes,
      remainingWorkingMinutes,
      remainingPercent:
        remainingRatio === null ? null : Math.max(0, Math.min(100, remainingRatio * 100)).toFixed(1),
      calcMethod: ctx.isWorkingDays ? "Ngày làm việc" : "Ngày tự nhiên",
      calcVersion: HSMC.CALC_VERSION,
      currentStep,
      delayedStep,
      stepDetails
    };
    if (raw._preferMDY) resultRecord.dateOrder = "MDY";
    return resultRecord;
  }

  /**
   * Xử lý toàn bộ dòng CSV → danh sách hồ sơ + danh sách cảnh báo.
   * @param {string[][]} rows Dòng CSV (dòng 0 là tiêu đề)
   * @param {object} config Cấu hình đã lưu
   * @param {Date} [now]
   */
  HSMC.processRows = function (rows, config, now, sheetName) {
    sheetName = sheetName || HSMC.SHEET_NAME;
    config = config || {};
    now = now || new Date();

    const header = rows[0] || [];
    const autoDetectedMapping = HSMC.detectColumnMapping(header);
    const customMapping = config.columnMapping && typeof config.columnMapping === "object" && Object.keys(config.columnMapping).length > 0
      ? config.columnMapping
      : null;
    const mapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING, autoDetectedMapping, customMapping || {});
    const colIdx = {};
    Object.keys(HSMC.DEFAULT_COLUMN_MAPPING).forEach((k) => {
      colIdx[k] = HSMC.colLetterToIndex(mapping[k] !== undefined ? mapping[k] : HSMC.DEFAULT_COLUMN_MAPPING[k]);
    });

    const requiredKeys = ["maHoSo", "ngayTiepNhan", "ngayHenTra", "trangThaiHoSo"];
    const missingKeys = requiredKeys.filter((k) => colIdx[k] < 0 || colIdx[k] >= header.length);
    if (missingKeys.length > 0 && header.length < 12) {
      throw new Error(
        `Cấu trúc cột chưa phù hợp (sheet hiện có ${header.length} cột). Vui lòng vào tab 'Cài đặt' để tùy chỉnh hoặc tự động nhận diện lại vị trí các cột.`
      );
    }

    const ctx = buildEvalContext(config, now);
    const preferMDY = HSMC.detectSheetDateOrder(rows, [colIdx.ngayTiepNhan, colIdx.ngayHenTra, colIdx.ngayKetThuc]);
    const allDossiers = [];
    const alertRecords = [];

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      if (!cols || cols.length === 0) continue;

      const getVal = (idx) => (idx >= 0 && idx < cols.length ? (cols[idx] || "").trim() : "");
      const maHoSo = getVal(colIdx.maHoSo);
      if (!maHoSo) continue;

      const ngayTiepNhan = getVal(colIdx.ngayTiepNhan);
      const ngayHenTra = getVal(colIdx.ngayHenTra);
      const ngayKetThuc = getVal(colIdx.ngayKetThuc);
      const trangThaiHoSo = getVal(colIdx.trangThaiHoSo);

      const dtStart = HSMC.parseCustomDate(ngayTiepNhan, 8, 0, 0, preferMDY);
      // Cột G không có giờ -> quy về cuối ngày 23:59:59 để hồ sơ kết thúc trong ngày hẹn trả tính "Hoàn thành đúng hạn"
      const dtEnd = HSMC.parseCustomDate(ngayHenTra, 23, 59, 59, preferMDY);
      // Ngày kết thúc không có giờ -> mặc định 00:00:00 (khớp cách biểu diễn ngày của Google Sheets khi so sánh H <= G)
      const dtFinish = HSMC.parseCustomDate(ngayKetThuc, 0, 0, 0, preferMDY);
      const isCompleted = dtFinish !== null || HSMC.isMeaningfulCell(ngayKetThuc) || HSMC.isFormulaFinalStatus(trangThaiHoSo);

      const item = evaluateDossierRecord({
        stt: getVal(colIdx.stt) || String(i),
        maHoSo,
        tenThuTuc: getVal(colIdx.tenThuTuc),
        tenLinhVuc: getVal(colIdx.tenLinhVuc),
        noiDung: getVal(colIdx.noiDung),
        ngayTiepNhan,
        ngayHenTra,
        ngayKetThuc,
        chuHoSo: getVal(colIdx.chuHoSo),
        nguoiNop: getVal(colIdx.nguoiNop),
        soDienThoai: getVal(colIdx.soDienThoai),
        trangThaiHoSo,
        sheetName,
        allSourceSheets: [sheetName],
        isCompleted,
        _dtStart: dtStart,
        _dtEnd: dtEnd,
        _dtFinish: dtFinish,
        _preferMDY: preferMDY,
        _headerRow: header,
        _mapping: mapping,
        _getVal: getVal
      }, ctx);

      allDossiers.push(item);

      if (item.formulaStatus === HSMC.PROGRESS.OVERDUE || item.formulaStatus === HSMC.PROGRESS.NEAR) {
        if (ctx.selectedFields.length === 0 || ctx.selectedFields.includes(item.tenLinhVuc)) {
          alertRecords.push(Object.assign({}, item, {
            alertStatus: item.formulaStatus === HSMC.PROGRESS.OVERDUE ? "HẾT HẠN" : "SẮP HẾT HẠN"
          }));
        }
      }
    }

    alertRecords.sort((a, b) => {
      if (a.alertStatus !== b.alertStatus) return a.alertStatus === "HẾT HẠN" ? -1 : 1;
      const am = a.remainingMinutes !== null && a.remainingMinutes !== undefined ? a.remainingMinutes : (a.remainingDays || 0) * 1440;
      const bm = b.remainingMinutes !== null && b.remainingMinutes !== undefined ? b.remainingMinutes : (b.remainingDays || 0) * 1440;
      return am - bm;
    });

    return { allDossiers, alertRecords, calcVersion: HSMC.CALC_VERSION, headers: header, detectedMapping: mapping };
  };


  /**
   * So sánh để quyết định bản ghi mới có thay thế bản ghi cũ cùng mã hồ sơ hay không (Phương án 2A, bảo vệ đầy đủ mốc ngày)
   */
  function shouldReplaceRecord(existing, incoming) {
    if (!existing) return true;
    if (!incoming) return false;

    // 1. Hồ sơ đã kết thúc (isCompleted = true) luôn ưu tiên hơn hồ sơ chưa kết thúc
    if (incoming.isCompleted && !existing.isCompleted) return true;
    if (!incoming.isCompleted && existing.isCompleted) return false;

    // 2. Bảo vệ ngày kết thúc: bản ghi có _dtFinish luôn thắng bản ghi thiếu _dtFinish
    if (incoming._dtFinish && !existing._dtFinish) return true;
    if (!incoming._dtFinish && existing._dtFinish) return false;
    if (incoming._dtFinish && existing._dtFinish) {
      if (incoming._dtFinish.getTime() > existing._dtFinish.getTime()) return true;
      if (incoming._dtFinish.getTime() < existing._dtFinish.getTime()) return false;
    }

    // 3. Bảo vệ ngày hẹn trả: bản ghi có _dtEnd luôn thắng bản ghi thiếu _dtEnd
    if (incoming._dtEnd && !existing._dtEnd) return true;
    if (!incoming._dtEnd && existing._dtEnd) return false;
    if (incoming._dtEnd && existing._dtEnd) {
      if (incoming._dtEnd.getTime() > existing._dtEnd.getTime()) return true;
      if (incoming._dtEnd.getTime() < existing._dtEnd.getTime()) return false;
    }

    // 4. Bảo vệ ngày tiếp nhận: bản ghi có _dtStart luôn thắng bản ghi thiếu _dtStart
    if (incoming._dtStart && !existing._dtStart) return true;
    if (!incoming._dtStart && existing._dtStart) return false;

    // 5. Khi ngang nhau hoàn toàn: bản ghi ở sheet xuất hiện sau được ưu tiên
    return true;
  }

  /**
   * Xử lý dữ liệu từ nhiều Sheet, tự nhận diện cột từng sheet và khử trùng lặp (Deduplicate) theo Mã hồ sơ
   * @param {Array<{sheetName: string, rows: string[][]}>} sheetsData
   * @param {object} config
   * @param {Date} [now]
   */
  HSMC.processMultiSheetData = function (sheetsData, config, now) {
    config = config || {};
    now = now || new Date();
    sheetsData = Array.isArray(sheetsData) ? sheetsData : [];

    const ctx = buildEvalContext(config, now);
    const dossierMap = new Map(); // key: lowercase maHoSo -> record
    let mainHeader = [];
    let mainMapping = null;
    const sheetsProcessed = [];

    sheetsData.forEach(function (sheetItem, sIdx) {
      const sName = sheetItem.sheetName || ("Sheet_" + (sIdx + 1));
      sheetsProcessed.push(sName);
      const rows = sheetItem.rows;
      if (!rows || rows.length <= 1) return;

      const header = rows[0] || [];
      if (sIdx === 0) mainHeader = header;

      const autoMapping = HSMC.detectColumnMapping(header);
      const customMapping = config.columnMapping && typeof config.columnMapping === "object" && Object.keys(config.columnMapping).length > 0
        ? config.columnMapping
        : null;
      const mapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING, autoMapping, customMapping || {});
      if (sIdx === 0) mainMapping = mapping;

      const colIdx = {};
      Object.keys(HSMC.DEFAULT_COLUMN_MAPPING).forEach(function (k) {
        colIdx[k] = HSMC.colLetterToIndex(mapping[k] !== undefined ? mapping[k] : HSMC.DEFAULT_COLUMN_MAPPING[k]);
      });

      const preferMDY = HSMC.detectSheetDateOrder(rows, [colIdx.ngayTiepNhan, colIdx.ngayHenTra, colIdx.ngayKetThuc]);

      for (let i = 1; i < rows.length; i++) {
        const cols = rows[i];
        if (!cols || cols.length === 0) continue;

        const getVal = function (idx) {
          return idx >= 0 && idx < cols.length ? (cols[idx] || "").trim() : "";
        };

        const maHoSo = getVal(colIdx.maHoSo);
        if (!maHoSo) continue;

        const ngayTiepNhan = getVal(colIdx.ngayTiepNhan);
        const ngayHenTra = getVal(colIdx.ngayHenTra);
        const ngayKetThuc = getVal(colIdx.ngayKetThuc);
        const trangThai = getVal(colIdx.trangThaiHoSo);

        const dtStart = HSMC.parseCustomDate(ngayTiepNhan, 8, 0, 0, preferMDY);
        const dtEnd = HSMC.parseCustomDate(ngayHenTra, 23, 59, 59, preferMDY);
        const dtFinish = HSMC.parseCustomDate(ngayKetThuc, 0, 0, 0, preferMDY);
        const isCompleted = dtFinish !== null || HSMC.isMeaningfulCell(ngayKetThuc) || HSMC.isFormulaFinalStatus(trangThai);

        const rawItem = {
          stt: getVal(colIdx.stt) || String(i),
          maHoSo,
          tenThuTuc: getVal(colIdx.tenThuTuc),
          tenLinhVuc: getVal(colIdx.tenLinhVuc),
          noiDung: getVal(colIdx.noiDung),
          ngayTiepNhan,
          ngayHenTra,
          ngayKetThuc,
          chuHoSo: getVal(colIdx.chuHoSo),
          nguoiNop: getVal(colIdx.nguoiNop),
          soDienThoai: getVal(colIdx.soDienThoai),
          trangThaiHoSo: trangThai,
          sheetName: sName,
          allSourceSheets: [sName],
          isCompleted,
          _dtStart: dtStart,
          _dtEnd: dtEnd,
          _dtFinish: dtFinish,
          _preferMDY: preferMDY,
          _headerRow: header,
          _mapping: mapping,
          _getVal: getVal
        };

        const normCode = maHoSo.toLowerCase().trim();
        if (!dossierMap.has(normCode)) {
          dossierMap.set(normCode, rawItem);
        } else {
          const existing = dossierMap.get(normCode);
          if (!existing.allSourceSheets.includes(sName)) {
            existing.allSourceSheets.push(sName);
          }
          if (shouldReplaceRecord(existing, rawItem)) {
            rawItem.allSourceSheets = existing.allSourceSheets;
            dossierMap.set(normCode, rawItem);
          }
        }
      }
    });

    const allDossiers = [];
    const alertRecords = [];

    dossierMap.forEach(function (raw) {
      const item = evaluateDossierRecord(raw, ctx);
      allDossiers.push(item);

      if (item.formulaStatus === HSMC.PROGRESS.OVERDUE || item.formulaStatus === HSMC.PROGRESS.NEAR) {
        if (ctx.selectedFields.length === 0 || ctx.selectedFields.includes(item.tenLinhVuc)) {
          alertRecords.push(Object.assign({}, item, {
            alertStatus: item.formulaStatus === HSMC.PROGRESS.OVERDUE ? "HẾT HẠN" : "SẮP HẾT HẠN"
          }));
        }
      }
    });

    alertRecords.sort(function (a, b) {
      if (a.alertStatus !== b.alertStatus) return a.alertStatus === "HẾT HẠN" ? -1 : 1;
      const am = a.remainingMinutes !== null && a.remainingMinutes !== undefined ? a.remainingMinutes : (a.remainingDays || 0) * 1440;
      const bm = b.remainingMinutes !== null && b.remainingMinutes !== undefined ? b.remainingMinutes : (b.remainingDays || 0) * 1440;
      return am - bm;
    });

    return {
      allDossiers,
      alertRecords,
      calcVersion: HSMC.CALC_VERSION,
      headers: mainHeader,
      detectedMapping: mainMapping || Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING),
      sheetsProcessed
    };
  };


  /**
   * Chuẩn hóa mã hồ sơ dùng làm khóa đối chiếu giữa Sheet dữ liệu và Sheet "Phân công"
   */
  HSMC.normalizeDossierCode = function (code) {
    if (code === null || code === undefined) return "";
    return String(code)
      .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  };

  /**
   * Chuẩn hóa tên Chuyên viên phụ trách:
   * - Đưa về Unicode NFC chuẩn để gộp "Trúc" (NFD) = "Trúc" (NFC), "Tuấn" = "Tuấn", "Tuyền" = "Tuyền"
   * - Khử dấu thanh bị gõ đúp (VD: "Tuấ́n" với 2 dấu sắc liên tiếp -> "Tuấn")
   * - Bỏ dấu câu thừa do gõ nhầm ở đầu/cuối tên (VD: "Sang'" -> "Sang")
   */
  HSMC.normalizeSpecialistName = function (raw) {
    if (raw === null || raw === undefined) return "";
    let s = String(raw)
      .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!s) return "";
    s = s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]+/g, function (marks) {
        let out = "";
        for (let i = 0; i < marks.length; i++) {
          if (out.indexOf(marks[i]) === -1) out += marks[i];
        }
        return out;
      })
      .normalize("NFC");
    s = s
      .replace(/^[\s'"`‘’“”,;.:·\-]+|[\s'"`‘’“”,;.:·\-]+$/g, "")
      .replace(/\s*,\s*/g, ", ")
      .replace(/\s+/g, " ")
      .trim();
    return s;
  };

  /**
   * Kiểm tra tên trang tính có phải là Sheet "Phân công" (không phân biệt hoa/thường và dấu)
   */
  HSMC.isAssignmentSheetName = function (sheetName, customAssignSheetName) {
    const target = normalizeViText(customAssignSheetName || HSMC.ASSIGNMENT_SHEET_NAME);
    const current = normalizeViText(sheetName);
    if (!target || !current) return false;
    return current === target;
  };

  /**
   * Kiểm tra tên trang tính có phải là Sheet "Chưa KQ" (không phân biệt hoa/thường và dấu)
   */
  HSMC.isNoResultSheetName = function (sheetName, customNoResultSheetName) {
    const target = normalizeViText(customNoResultSheetName || HSMC.NO_RESULT_SHEET_NAME);
    const current = normalizeViText(sheetName);
    if (!target || !current) return false;
    return current === target;
  };

  /**
   * Tìm dòng tiêu đề và vị trí cột Số/Mã hồ sơ (mặc định Cột B) + Chuyên viên phân công (mặc định Cột C)
   */
  HSMC.detectAssignmentHeader = function (rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      return { foundHeader: false, headerRowIdx: 0, codeIdx: 1, assigneeIdx: 2 };
    }
    const maxScan = Math.min(rows.length, 6);
    for (let r = 0; r < maxScan; r++) {
      const row = rows[r];
      if (!Array.isArray(row) || row.length < 2) continue;
      let codeIdx = -1;
      let bestCodeScore = 0;
      let assigneeIdx = -1;
      let bestAssigneeScore = 0;

      for (let c = 0; c < row.length; c++) {
        const h = normalizeViText(row[c]);
        if (!h) continue;

        if (h === "ma ho so" || h === "so ho so" || h === "mahs") {
          if (100 > bestCodeScore) { codeIdx = c; bestCodeScore = 100; }
        } else if (h.includes("ma ho so") || h.includes("so ho so") || h.includes("mahs")) {
          if (80 > bestCodeScore) { codeIdx = c; bestCodeScore = 80; }
        }

        const isExcludedCol = /^(ngay|thoi gian|thoi diem|gio|ghi chu|trang thai|tinh trang|so ngay|hinh thuc|don vi|ten thu tuc|ten linh vuc|linh vuc|thu tuc|chu ho so|nguoi nop|so dien thoai)(?:[,/\-\s]|$)/.test(h) ||
          h.includes("tiep nhan") || h.includes("hen tra") || h.includes("ket thuc");
        if (!isExcludedCol) {
          if (h === "phan cong" || h === "chuyen vien" || h === "chuyen vien phu trach" || h === "chuyen vien xu ly") {
            if (100 > bestAssigneeScore) { assigneeIdx = c; bestAssigneeScore = 100; }
          } else if (h.includes("chuyen vien") || h.includes("can bo phu trach") || h.includes("can bo xu ly") || h.includes("nguoi phu trach") || h.includes("nguoi xu ly") || h.includes("nguoi thuc hien")) {
            if (90 > bestAssigneeScore) { assigneeIdx = c; bestAssigneeScore = 90; }
          } else if (h.includes("phan cong")) {
            if (75 > bestAssigneeScore) { assigneeIdx = c; bestAssigneeScore = 75; }
          } else if (h.includes("phu trach") || h === "can bo" || h === "nhan vien" || h === "cv") {
            if (60 > bestAssigneeScore) { assigneeIdx = c; bestAssigneeScore = 60; }
          }
        }
      }

      if (assigneeIdx >= 0 && codeIdx >= 0) {
        return { foundHeader: true, headerRowIdx: r, codeIdx, assigneeIdx };
      }
      if (assigneeIdx >= 0 && codeIdx < 0) {
        return { foundHeader: true, headerRowIdx: r, codeIdx: 1, assigneeIdx };
      }
    }
    return { foundHeader: false, headerRowIdx: 0, codeIdx: 1, assigneeIdx: 2 };
  };

  /**
   * Nhận diện bảng dữ liệu hồ sơ chính (Nhập DL) để không nhầm khi Google Sheets fallback về Sheet 1
   */
  function looksLikeMainDossierSheet(headerRow) {
    if (!Array.isArray(headerRow) || headerRow.length === 0) return false;
    const joined = normalizeViText(headerRow.join(" "));
    let hits = 0;
    if (joined.includes("thu tuc")) hits++;
    if (joined.includes("linh vuc")) hits++;
    if (joined.includes("tiep nhan")) hits++;
    if (joined.includes("hen tra")) hits++;
    if (joined.includes("trang thai")) hits++;
    return hits >= 2;
  }

  /**
   * Kiểm tra dữ liệu CSV tải về có thực sự là Sheet "Phân công" hay không
   * (chặn trường hợp Google Sheets âm thầm trả về Sheet 1 "Nhập DL" khi không tìm thấy tên tab).
   */
  function looksLikeAssignmentSheetRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return false;
    const det = HSMC.detectAssignmentHeader(rows);
    if (det.foundHeader) return true;
    // Nếu không có cột "Phân công"/"Chuyên viên" mà lại là bảng hồ sơ chính (Nhập DL) → loại bỏ ngay
    if (looksLikeMainDossierSheet(rows[0])) return false;
    // Nếu có dòng tiêu đề gọn (<= 6 cột) chứa "Số hồ sơ"/"Mã hồ sơ" và có ít nhất 3 cột → chấp nhận
    const firstRowNorm = normalizeViText((rows[0] || []).join(" "));
    if (rows[0].length >= 3 && rows[0].length <= 6 && (firstRowNorm.includes("so ho so") || firstRowNorm.includes("ma ho so"))) {
      return true;
    }
    // Trường hợp Sheet "Phân công" không có dòng tiêu đề nhưng có bảng gọn (<= 6 cột) và cột B chứa mã hồ sơ, cột C có tên chuyên viên
    if (rows[0].length >= 3 && rows[0].length <= 6) {
      let validPairs = 0;
      const sampleEnd = Math.min(rows.length, 20);
      for (let i = 0; i < sampleEnd; i++) {
        const r = rows[i];
        if (!r || r.length < 3) continue;
        const b = String(r[1] || "").trim();
        const c = String(r[2] || "").trim();
        if (b && /[A-Za-z0-9]{2,}[.\-_\/]\d{4,}/.test(b) && HSMC.isMeaningfulCell(c)) {
          validPairs++;
        }
      }
      return validPairs > 0;
    }
    return false;
  }

  /**
   * Đọc bảng ánh xạ Mã hồ sơ → Chuyên viên phụ trách từ các dòng CSV của Sheet "Phân công".
   * Nếu một mã hồ sơ xuất hiện nhiều dòng (phân công lại), ưu tiên dòng xuất hiện sau cùng có tên hợp lệ.
   */
  HSMC.parseAssignmentMap = function (rows, assignConfig) {
    const map = new Map();
    const specialistsSet = new Set();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { map, totalRows: 0, uniqueCodes: 0, specialists: [], detectedCols: { codeCol: "B", assigneeCol: "C" } };
    }

    const det = HSMC.detectAssignmentHeader(rows);
    const cfg = assignConfig || {};
    const customCodeIdx = cfg.codeCol ? HSMC.colLetterToIndex(cfg.codeCol) : -1;
    const customAssigneeIdx = cfg.assigneeCol ? HSMC.colLetterToIndex(cfg.assigneeCol) : -1;

    // Ưu tiên cột phát hiện từ tiêu đề khi người dùng giữ mặc định B/C; nếu người dùng cấu hình cột khác thì tôn trọng
    const useCustomCode = customCodeIdx >= 0 && (String(cfg.codeCol).trim().toUpperCase() !== "B" || !det.foundHeader);
    const useCustomAssignee = customAssigneeIdx >= 0 && (String(cfg.assigneeCol).trim().toUpperCase() !== "C" || !det.foundHeader);

    const codeIdx = useCustomCode ? customCodeIdx : det.codeIdx;
    const assigneeIdx = useCustomAssignee ? customAssigneeIdx : det.assigneeIdx;
    const startRow = det.foundHeader ? det.headerRowIdx + 1 : (looksLikeDossierHeader(rows[0]) ? 1 : 0);

    let totalRows = 0;
    for (let i = startRow; i < rows.length; i++) {
      const cols = rows[i];
      if (!cols || cols.length === 0) continue;
      const rawCode = codeIdx >= 0 && codeIdx < cols.length ? String(cols[codeIdx] || "").trim() : "";
      const rawAssignee = assigneeIdx >= 0 && assigneeIdx < cols.length ? String(cols[assigneeIdx] || "").trim() : "";
      if (!rawCode) continue;
      // Bỏ qua dòng tiêu đề lặp lại nếu bảng không có header chuẩn ở dòng 0
      const normCodeHdr = normalizeViText(rawCode);
      if (normCodeHdr === "so ho so" || normCodeHdr === "ma ho so" || normCodeHdr === "mahs") continue;
      if (!HSMC.isMeaningfulCell(rawAssignee)) continue;

      const cleanAssignee = HSMC.normalizeSpecialistName(rawAssignee);
      const normKey = HSMC.normalizeDossierCode(rawCode);
      if (!normKey || !cleanAssignee) continue;

      map.set(normKey, cleanAssignee);
      specialistsSet.add(cleanAssignee);
      totalRows++;
    }

    const specialists = Array.from(specialistsSet).sort((a, b) => a.localeCompare(b, "vi"));
    return {
      map,
      totalRows,
      uniqueCodes: map.size,
      specialists,
      detectedCols: {
        codeCol: HSMC.indexToColLetter(codeIdx) || "B",
        assigneeCol: HSMC.indexToColLetter(assigneeIdx) || "C"
      }
    };
  };

  /**
   * Tải CSV Sheet "Phân công" theo tên (có hỗ trợ tra cứu gid không phân biệt hoa/thường và từ chối fallback nhầm sang Sheet 1).
   * Trả về null nhẹ nhàng nếu bảng tính không có Sheet "Phân công".
   */
  HSMC.fetchAssignmentSheetCSV = async function (url, sheetName, fetchText) {
    if (!url || !HSMC.isValidSheetUrl(url)) return null;
    const targetName = sheetName === undefined || sheetName === null
      ? HSMC.ASSIGNMENT_SHEET_NAME
      : String(sheetName).trim();
    if (!targetName) return null;

    const sheetId = HSMC.getSheetId(url);
    const findMappedSheet = (name) => {
      const gidMap = (HSMC._sheetGidMapById && sheetId && HSMC._sheetGidMapById[sheetId]) || null;
      if (!gidMap) return null;
      if (gidMap[name]) return { name, gid: gidMap[name] };
      const normTarget = normalizeViText(name);
      const keys = Object.keys(gidMap);
      for (let i = 0; i < keys.length; i++) {
        if (normalizeViText(keys[i]) === normTarget) {
          return { name: keys[i], gid: gidMap[keys[i]] };
        }
      }
      return null;
    };

    const tryDownload = async (resolvedName, resolvedGid) => {
      const candidates = HSMC.buildSheetUrls(url, resolvedName, resolvedGid);
      for (let i = 0; i < candidates.length; i++) {
        let text = null;
        try {
          text = await fetchText(candidates[i]);
        } catch (e) {
          text = null;
        }
        if (!text || !text.trim()) continue;
        const trimmed = text.trim();
        if (/^<!DOCTYPE/i.test(trimmed) || /^<html/i.test(trimmed) || trimmed.includes("accounts.google.com")) continue;
        if (trimmed.includes("google.visualization.Query.setResponse") && trimmed.includes('"status":"error"')) continue;
        const rows = HSMC.parseFullCSV(text);
        if (looksLikeAssignmentSheetRows(rows)) {
          return { sheetName: resolvedName, csvText: text, rows };
        }
      }
      return null;
    };

    let mapped = findMappedSheet(targetName);
    let found = await tryDownload(mapped ? mapped.name : targetName, mapped ? mapped.gid : null);
    if (found) return found;

    // Nếu chưa có gid hoặc tên tab khác chữ hoa/thường → quét lại danh sách tab để lấy đúng tên & gid
    try {
      await HSMC.fetchSheetNames(url, fetchText);
      mapped = findMappedSheet(targetName);
      if (mapped) {
        found = await tryDownload(mapped.name, mapped.gid);
        if (found) return found;
      }
    } catch (e) {}

    return null;
  };

  /**
   * Gắn tên Chuyên viên phụ trách (chuyenVien) vào toàn bộ danh sách hồ sơ & cảnh báo.
   * Quy tắc 1A: Hồ sơ "Đã rút hồ sơ" / "Không được tiếp nhận" luôn để trống chuyên viên để không tính vào khối lượng chuyên viên.
   */
  HSMC.applyAssignments = function (allDossiers, alertRecords, assignmentMap) {
    let matchedCount = 0;
    const hasMap = assignmentMap && assignmentMap.size > 0;
    (allDossiers || []).forEach((item) => {
      if (HSMC.isSpecialistEditLocked(item)) {
        item.chuyenVien = "";
        return;
      }
      const key = HSMC.normalizeDossierCode(item.maHoSo);
      const person = hasMap && key ? (assignmentMap.get(key) || "") : "";
      item.chuyenVien = person;
      if (person) matchedCount++;
    });
    (alertRecords || []).forEach((item) => {
      if (HSMC.isSpecialistEditLocked(item)) {
        item.chuyenVien = "";
        return;
      }
      const key = HSMC.normalizeDossierCode(item.maHoSo);
      item.chuyenVien = hasMap && key ? (assignmentMap.get(key) || "") : "";
    });
    return matchedCount;
  };

  /**
   * Tải CSV Sheet "Chưa KQ" theo đúng gid (tránh tuyệt đối fallback nhầm sang Sheet 1 "Nhập DL").
   * - Trả về null nếu không tìm thấy tab "Chưa KQ" (hoặc đang tắt).
   * - Trả về { sheetName, found: true, rows: [] } nếu tab tồn tại nhưng hiện đang trống.
   */
  HSMC.fetchNoResultSheetCSV = async function (url, sheetName, fetchText) {
    if (!url || !HSMC.isValidSheetUrl(url)) return null;
    const targetName = sheetName === undefined || sheetName === null
      ? HSMC.NO_RESULT_SHEET_NAME
      : String(sheetName).trim();
    if (!targetName) return null;

    const sheetId = HSMC.getSheetId(url);
    const findMappedSheet = (name) => {
      const gidMap = (HSMC._sheetGidMapById && sheetId && HSMC._sheetGidMapById[sheetId]) || null;
      if (!gidMap) return null;
      if (gidMap[name]) return { name, gid: gidMap[name] };
      const normTarget = normalizeViText(name);
      const keys = Object.keys(gidMap);
      for (let i = 0; i < keys.length; i++) {
        if (normalizeViText(keys[i]) === normTarget) {
          return { name: keys[i], gid: gidMap[keys[i]] };
        }
      }
      return null;
    };

    let mapped = findMappedSheet(targetName);
    if (!mapped) {
      try {
        await HSMC.fetchSheetNames(url, fetchText);
        mapped = findMappedSheet(targetName);
      } catch (e) {}
    }
    if (!mapped || !mapped.gid) return null;

    const base = "https://docs.google.com/spreadsheets/d/" + sheetId;
    const candidates = [
      `${base}/export?format=csv&gid=${mapped.gid}`,
      `${base}/gviz/tq?tqx=out:csv&gid=${mapped.gid}`
    ];

    let gotValidEmpty = false;
    for (let i = 0; i < candidates.length; i++) {
      let text = null;
      try {
        text = await fetchText(candidates[i]);
      } catch (e) {
        text = null;
      }
      if (text === null || text === undefined) continue;
      const trimmed = String(text).trim();
      if (!trimmed) {
        gotValidEmpty = true;
        continue;
      }
      if (/^<!DOCTYPE/i.test(trimmed) || /^<html/i.test(trimmed) || trimmed.includes("accounts.google.com")) continue;
      if (trimmed.includes("google.visualization.Query.setResponse") && trimmed.includes('"status":"error"')) continue;
      const rows = HSMC.parseFullCSV(text);
      return { sheetName: mapped.name, found: true, csvText: text, rows };
    }

    if (gotValidEmpty) {
      return { sheetName: mapped.name, found: true, csvText: "", rows: [] };
    }
    return null;
  };

  /**
   * Quy trình đầy đủ: hỗ trợ đơn sheet hoặc đa sheet tùy cấu hình selectedSheets,
   * tự động đọc Sheet "Phân công" để ghép Chuyên viên phụ trách theo Mã hồ sơ,
   * và đọc riêng Sheet "Chưa KQ" (không gộp vào allDossiers / KPI).
   */
  HSMC.runCheck = async function (sheetUrl, config, fetchText, now) {
    config = config || {};
    var assignSheetName = config.assignmentSheetName === undefined
      ? HSMC.ASSIGNMENT_SHEET_NAME
      : String(config.assignmentSheetName).trim();
    var noResultSheetName = config.noResultSheetName === undefined
      ? HSMC.NO_RESULT_SHEET_NAME
      : String(config.noResultSheetName).trim();

    var rawSelected = Array.isArray(config.selectedSheets) && config.selectedSheets.length > 0
      ? config.selectedSheets.filter(Boolean)
      : [HSMC.SHEET_NAME];
    // Không đọc Sheet "Phân công" và "Chưa KQ" như sheet danh sách hồ sơ chính
    var selectedSheets = rawSelected.filter(function (s) {
      if (assignSheetName && HSMC.isAssignmentSheetName(s, assignSheetName)) return false;
      if (noResultSheetName && HSMC.isNoResultSheetName(s, noResultSheetName)) return false;
      return true;
    });
    if (selectedSheets.length === 0) selectedSheets = [HSMC.SHEET_NAME];

    var res;
    if (selectedSheets.length > 1) {
      var sheetsData = await HSMC.fetchMultipleSheetsCSV(sheetUrl, selectedSheets, fetchText);
      res = HSMC.processMultiSheetData(sheetsData, config, now);
    } else {
      var singleSheet = selectedSheets[0] || HSMC.SHEET_NAME;
      var csvText = await HSMC.fetchSingleSheetCSV(sheetUrl, singleSheet, fetchText);
      if (!csvText) {
        res = {
          allDossiers: [],
          alertRecords: [],
          calcVersion: HSMC.CALC_VERSION,
          headers: [],
          detectedMapping: Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING),
          sheetsProcessed: [singleSheet]
        };
      } else {
        var rows = HSMC.parseFullCSV(csvText);
        if (rows.length <= 1) {
          var header = rows[0] || [];
          res = {
            allDossiers: [],
            alertRecords: [],
            calcVersion: HSMC.CALC_VERSION,
            headers: header,
            detectedMapping: HSMC.detectColumnMapping(header),
            sheetsProcessed: [singleSheet]
          };
        } else {
          res = HSMC.processRows(rows, config, now, singleSheet);
          res.sheetsProcessed = [singleSheet];
        }
      }
    }

    // Tự động ghép Chuyên viên phụ trách từ Sheet "Phân công" (lỗi/không tồn tại tab không làm hỏng luồng chính)
    var assignmentMeta = {
      sheetName: assignSheetName,
      found: false,
      uniqueCodes: 0,
      matchedDossiers: 0,
      specialistCount: 0,
      detectedCols: {
        codeCol: config.assignmentCodeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol,
        assigneeCol: config.assignmentAssigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol
      }
    };
    var assignMap = null;
    if (assignSheetName) {
      try {
        var assignData = await HSMC.fetchAssignmentSheetCSV(sheetUrl, assignSheetName, fetchText);
        if (assignData && assignData.rows && assignData.rows.length > 0) {
          var parsedAssign = HSMC.parseAssignmentMap(assignData.rows, {
            codeCol: config.assignmentCodeCol,
            assigneeCol: config.assignmentAssigneeCol
          });
          assignMap = parsedAssign.map;
          var matched = HSMC.applyAssignments(res.allDossiers, res.alertRecords, assignMap);
          assignmentMeta = {
            sheetName: assignData.sheetName,
            found: true,
            uniqueCodes: parsedAssign.uniqueCodes,
            matchedDossiers: matched,
            specialistCount: parsedAssign.specialists.length,
            detectedCols: parsedAssign.detectedCols
          };
        } else {
          HSMC.applyAssignments(res.allDossiers, res.alertRecords, null);
        }
      } catch (e) {
        HSMC.applyAssignments(res.allDossiers, res.alertRecords, null);
      }
    } else {
      HSMC.applyAssignments(res.allDossiers, res.alertRecords, null);
    }

    // Đọc riêng Sheet "Chưa KQ" (không gộp vào allDossiers / KPI, vẫn ghép Chuyên viên từ "Phân công")
    var noResultDossiers = [];
    var noResultMeta = {
      sheetName: noResultSheetName,
      found: false,
      totalRaw: 0,
      matchedSpecialists: 0
    };
    if (noResultSheetName) {
      try {
        var nrData = await HSMC.fetchNoResultSheetCSV(sheetUrl, noResultSheetName, fetchText);
        if (nrData && nrData.found) {
          noResultMeta.sheetName = nrData.sheetName;
          noResultMeta.found = true;
          if (Array.isArray(nrData.rows) && nrData.rows.length > 1) {
            var nrConfig = Object.assign({}, config, {
              selectedFields: [],
              selectedStatuses: []
            });
            var nrRes = HSMC.processRows(nrData.rows, nrConfig, now, nrData.sheetName);
            var seenNr = new Set();
            (nrRes.allDossiers || []).forEach(function (item) {
              if (!item || !item.maHoSo) return;
              var norm = HSMC.normalizeDossierCode(item.maHoSo);
              if (norm && seenNr.has(norm)) return;
              if (norm) seenNr.add(norm);
              item._isNoResult = true;
              noResultDossiers.push(item);
            });
            var nrMatched = HSMC.applyAssignments(noResultDossiers, [], assignMap);
            noResultMeta.totalRaw = noResultDossiers.length;
            noResultMeta.matchedSpecialists = nrMatched;
          }
        }
      } catch (e) {}
    }

    res.assignmentMeta = assignmentMeta;
    res.noResultDossiers = noResultDossiers;
    res.noResultMeta = noResultMeta;
    return res;
  };


  HSMC.extractMetadata = function (rows, mapping) {
    const detected = HSMC.detectColumnMapping(rows && rows[0]);
    const customMapping = mapping && typeof mapping === "object" && Object.keys(mapping).length > 0 ? mapping : null;
    mapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING, detected, customMapping || {});
    const fieldIdx = HSMC.colLetterToIndex(mapping.tenLinhVuc);
    const statusIdx = HSMC.colLetterToIndex(mapping.trangThaiHoSo);

    const fIdx = fieldIdx >= 0 ? fieldIdx : 3;
    const sIdx = statusIdx >= 0 ? statusIdx : 11;

    const fields = new Set();
    const statuses = new Set();
    for (let i = 1; i < (rows ? rows.length : 0); i++) {
      const r = rows[i];
      if (r && r[fIdx]) {
        const v = r[fIdx].trim();
        if (v) fields.add(v);
      }
      if (r && r[sIdx]) {
        const v = r[sIdx].trim();
        if (v) statuses.add(v);
      }
    }
    const sortVi = (a, b) => a.localeCompare(b, "vi");
    const allFields = Array.from(fields).filter(Boolean).sort(sortVi);
    const allStatuses = Array.from(statuses).filter(Boolean).sort(sortVi);
    const detectedSteps = HSMC.detectWorkflowSteps(rows && rows[0], mapping);

    return {
      headers: (rows && rows[0]) || [],
      fields: allFields,
      statuses: allStatuses,
      mapping: mapping,
      detectedSteps: detectedSteps,
      defaultActiveStatuses: allStatuses.filter((s) => HSMC.isMonitoredStatusByDefault(s)),
      totalRows: Math.max(0, (rows ? rows.length : 0) - 1)
    };
  };

  /**
   * Trích xuất Metadata (Fields, Statuses, Columns) từ nhiều Sheet để tổng hợp vào cấu hình
   */
  HSMC.extractMultiSheetMetadata = function (sheetsData, customMapping) {
    if (!Array.isArray(sheetsData) || sheetsData.length === 0) {
      return HSMC.extractMetadata([], customMapping);
    }
    var allFields = new Set();
    var allStatuses = new Set();
    var totalRows = 0;
    var mainHeader = [];
    var mainMapping = null;
    var mainPickedByHeader = false;

    sheetsData.forEach(function (sheetItem) {
      var rows = sheetItem && sheetItem.rows;
      if (!rows || rows.length === 0) return;
      var headerRow = rows[0] || [];
      var looksGood = looksLikeDossierHeader(headerRow);
      var meta = HSMC.extractMetadata(rows, customMapping);
      if (!mainMapping || (looksGood && !mainPickedByHeader)) {
        mainHeader = headerRow;
        mainMapping = meta.mapping;
        mainPickedByHeader = looksGood;
      }
      meta.fields.forEach(function (f) { allFields.add(f); });
      meta.statuses.forEach(function (s) { allStatuses.add(s); });
      totalRows += meta.totalRows;
    });

    var sortVi = function (a, b) { return a.localeCompare(b, "vi"); };
    var sortedFields = Array.from(allFields).filter(Boolean).sort(sortVi);
    var sortedStatuses = Array.from(allStatuses).filter(Boolean).sort(sortVi);
    var finalMapping = mainMapping || Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING);
    var detectedSteps = HSMC.detectWorkflowSteps(mainHeader, finalMapping);

    return {
      headers: mainHeader,
      fields: sortedFields,
      statuses: sortedStatuses,
      mapping: finalMapping,
      detectedSteps: detectedSteps,
      defaultActiveStatuses: sortedStatuses.filter(function (s) { return HSMC.isMonitoredStatusByDefault(s); }),
      totalRows: totalRows,
      availableSheets: sheetsData.map(function (s) { return s.sheetName; })
    };
  };


  // ---------------------------------------------------------------
  // XUẤT EXCEL (.XLSX) CHUẨN OOXML THUẦN JAVASCRIPT (KHÔNG CẦN THƯ VIỆN NGOÀI)
  // ---------------------------------------------------------------
  const XLSX_CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      t[i] = c >>> 0;
    }
    return t;
  })();

  function xlsxCrc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = XLSX_CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function xlsxEscapeXml(str) {
    return String(str === null || str === undefined ? "" : str)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function xlsxSanitizeSheetName(raw, usedSet, fallbackIdx) {
    let name = String(raw || ("Sheet_" + fallbackIdx))
      .replace(/[:\\\/\?\*\[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^'+|'+$/g, "");
    if (!name) name = "Sheet_" + fallbackIdx;
    if (name.length > 31) name = name.slice(0, 31).trim();
    let candidate = name;
    let n = 2;
    while (usedSet.has(candidate.toLowerCase())) {
      const suffix = "_" + n++;
      candidate = name.slice(0, 31 - suffix.length) + suffix;
    }
    usedSet.add(candidate.toLowerCase());
    return candidate;
  }

  function xlsxBuildStylesXml() {
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<numFmts count="1">' +
        '<numFmt numFmtId="164" formatCode="0.0%"/>' +
      '</numFmts>' +
      '<fonts count="6">' +
        '<font><sz val="10.5"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="14"/><color rgb="FF1E3A8A"/><name val="Calibri"/></font>' +
        '<font><i/><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="10.5"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="10.5"/><color rgb="FF0F172A"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="10.5"/><color rgb="FFB91C1C"/><name val="Calibri"/></font>' +
      '</fonts>' +
      '<fills count="6">' +
        '<fill><patternFill patternType="none"/></fill>' +
        '<fill><patternFill patternType="gray125"/></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/><bgColor indexed="64"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFDBEAFE"/><bgColor indexed="64"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/><bgColor indexed="64"/></patternFill></fill>' +
      '</fills>' +
      '<borders count="4">' +
        '<border><left/><right/><top/><bottom/><diagonal/></border>' +
        '<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
        '<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="thin"><color rgb="FFE2E8F0"/></bottom><diagonal/></border>' +
        '<border><left style="thin"><color rgb="FF93C5FD"/></left><right style="thin"><color rgb="FF93C5FD"/></right><top style="thin"><color rgb="FF93C5FD"/></top><bottom style="thin"><color rgb="FF93C5FD"/></bottom><diagonal/></border>' +
      '</borders>' +
      '<cellStyleXfs count="1">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
      '</cellStyleXfs>' +
      '<cellXfs count="13">' +
        // 0: Normal
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        // 1: Report Title
        '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
        // 2: Subtitle / Filter meta
        '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
        // 3: Table Header
        '<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        // 4: Body Text Left
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
        // 5: Body Integer Right (#,##0)
        '<xf numFmtId="3" fontId="0" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 6: Body Percent Right (0.0%)
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 7: Body Center
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
        // 8: Total Text Bold
        '<xf numFmtId="0" fontId="4" fillId="3" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
        // 9: Total Integer Bold
        '<xf numFmtId="3" fontId="4" fillId="3" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 10: Total Percent Bold
        '<xf numFmtId="164" fontId="4" fillId="3" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
        // 11: KPI Label Bold
        '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>' +
        // 12: Alert Danger Number
        '<xf numFmtId="3" fontId="5" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
      '</cellXfs>' +
      '</styleSheet>'
    );
  }

  function xlsxBuildSheetXml(sheet) {
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    const maxRow = Math.max(1, rows.length);
    let maxCol = 1;
    rows.forEach((r) => {
      const cells = Array.isArray(r) ? r : (r && Array.isArray(r.cells) ? r.cells : []);
      if (cells.length > maxCol) maxCol = cells.length;
    });
    const lastColLetter = HSMC.indexToColLetter(maxCol - 1) || "A";
    const parts = [];
    parts.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
    parts.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">');
    parts.push(`<dimension ref="A1:${lastColLetter}${maxRow}"/>`);

    const freezeRow = Number(sheet.freezeRow) || 0;
    if (freezeRow > 0) {
      parts.push(`<sheetViews><sheetView workbookViewId="0"><pane ySplit="${freezeRow}" topLeftCell="A${freezeRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`);
    } else {
      parts.push('<sheetViews><sheetView workbookViewId="0"/></sheetViews>');
    }
    parts.push('<sheetFormatPr defaultRowHeight="20"/>');

    if (Array.isArray(sheet.colWidths) && sheet.colWidths.length > 0) {
      parts.push('<cols>');
      sheet.colWidths.forEach((w, idx) => {
        const width = Math.max(6, Math.min(90, Number(w) || 14));
        parts.push(`<col min="${idx + 1}" max="${idx + 1}" width="${width}" customWidth="1"/>`);
      });
      parts.push('</cols>');
    }

    parts.push('<sheetData>');
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const rowObj = rows[rIdx];
      const cells = Array.isArray(rowObj) ? rowObj : (rowObj && Array.isArray(rowObj.cells) ? rowObj.cells : []);
      const heightAttr = rowObj && !Array.isArray(rowObj) && rowObj.height ? ` ht="${rowObj.height}" customHeight="1"` : "";
      const rowNum = rIdx + 1;
      parts.push(`<row r="${rowNum}"${heightAttr}>`);
      for (let cIdx = 0; cIdx < cells.length; cIdx++) {
        const rawCell = cells[cIdx];
        if (rawCell === null || rawCell === undefined) continue;
        const isObj = typeof rawCell === "object" && rawCell !== null;
        const val = isObj ? rawCell.v : rawCell;
        const styleId = isObj && rawCell.s !== undefined ? Number(rawCell.s) : 0;
        const styleAttr = styleId > 0 ? ` s="${styleId}"` : "";
        const ref = `${HSMC.indexToColLetter(cIdx)}${rowNum}`;

        if (val === null || val === undefined || val === "") {
          if (styleId > 0) parts.push(`<c r="${ref}"${styleAttr}/>`);
          continue;
        }
        if (typeof val === "number" && isFinite(val) && (!isObj || rawCell.t !== "s")) {
          parts.push(`<c r="${ref}"${styleAttr}><v>${val}</v></c>`);
        } else {
          parts.push(`<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${xlsxEscapeXml(val)}</t></is></c>`);
        }
      }
      parts.push('</row>');
    }
    parts.push('</sheetData>');

    if (sheet.autoFilterRef) {
      parts.push(`<autoFilter ref="${xlsxEscapeXml(sheet.autoFilterRef)}"/>`);
    }

    if (Array.isArray(sheet.merges) && sheet.merges.length > 0) {
      parts.push(`<mergeCells count="${sheet.merges.length}">`);
      sheet.merges.forEach((ref) => {
        parts.push(`<mergeCell ref="${xlsxEscapeXml(ref)}"/>`);
      });
      parts.push('</mergeCells>');
    }

    parts.push('</worksheet>');
    return parts.join("");
  }

  function xlsxBuildZipStore(entries) {
    const encoder = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

    const prepared = entries.map((e) => {
      const nameBytes = encoder.encode(e.name);
      const dataBytes = typeof e.content === "string" ? encoder.encode(e.content) : e.content;
      const crc = xlsxCrc32(dataBytes);
      return { nameBytes, dataBytes, crc };
    });

    let localTotal = 0;
    let cdTotal = 0;
    prepared.forEach((p) => {
      p.offset = localTotal;
      localTotal += 30 + p.nameBytes.length + p.dataBytes.length;
      cdTotal += 46 + p.nameBytes.length;
    });

    const out = new Uint8Array(localTotal + cdTotal + 22);
    const dv = new DataView(out.buffer);
    let pos = 0;

    // 1. Local File Headers + File Data
    prepared.forEach((p) => {
      dv.setUint32(pos, 0x04034B50, true);
      dv.setUint16(pos + 4, 20, true);
      dv.setUint16(pos + 6, 0x0800, true);
      dv.setUint16(pos + 8, 0, true);
      dv.setUint16(pos + 10, dosTime, true);
      dv.setUint16(pos + 12, dosDate, true);
      dv.setUint32(pos + 14, p.crc, true);
      dv.setUint32(pos + 18, p.dataBytes.length, true);
      dv.setUint32(pos + 22, p.dataBytes.length, true);
      dv.setUint16(pos + 26, p.nameBytes.length, true);
      dv.setUint16(pos + 28, 0, true);
      out.set(p.nameBytes, pos + 30);
      out.set(p.dataBytes, pos + 30 + p.nameBytes.length);
      pos += 30 + p.nameBytes.length + p.dataBytes.length;
    });

    // 2. Central Directory Headers
    const cdOffset = pos;
    prepared.forEach((p) => {
      dv.setUint32(pos, 0x02014B50, true);
      dv.setUint16(pos + 4, 20, true);
      dv.setUint16(pos + 6, 20, true);
      dv.setUint16(pos + 8, 0x0800, true);
      dv.setUint16(pos + 10, 0, true);
      dv.setUint16(pos + 12, dosTime, true);
      dv.setUint16(pos + 14, dosDate, true);
      dv.setUint32(pos + 16, p.crc, true);
      dv.setUint32(pos + 20, p.dataBytes.length, true);
      dv.setUint32(pos + 24, p.dataBytes.length, true);
      dv.setUint16(pos + 28, p.nameBytes.length, true);
      dv.setUint16(pos + 30, 0, true);
      dv.setUint16(pos + 32, 0, true);
      dv.setUint16(pos + 34, 0, true);
      dv.setUint16(pos + 36, 0, true);
      dv.setUint32(pos + 38, 0, true);
      dv.setUint32(pos + 42, p.offset, true);
      out.set(p.nameBytes, pos + 46);
      pos += 46 + p.nameBytes.length;
    });

    // 3. End of Central Directory
    dv.setUint32(pos, 0x06054B50, true);
    dv.setUint16(pos + 4, 0, true);
    dv.setUint16(pos + 6, 0, true);
    dv.setUint16(pos + 8, prepared.length, true);
    dv.setUint16(pos + 10, prepared.length, true);
    dv.setUint32(pos + 12, cdTotal, true);
    dv.setUint32(pos + 16, cdOffset, true);
    dv.setUint16(pos + 20, 0, true);

    return out;
  }

  /**
   * Tạo Blob tệp Excel (.xlsx) chuẩn OOXML hỗ trợ nhiều sheet, tiếng Việt UTF-8 và định dạng bảng.
   * @param {Array<{name: string, colWidths?: number[], freezeRow?: number, autoFilterRef?: string, merges?: string[], rows: Array}>} sheets
   * @returns {Blob}
   */
  HSMC.buildXlsxBlob = function (sheets) {
    const list = Array.isArray(sheets) && sheets.length > 0 ? sheets : [{ name: "Sheet1", rows: [] }];
    const usedNames = new Set();
    const safeSheets = list.map((s, idx) => Object.assign({}, s, {
      safeName: xlsxSanitizeSheetName(s.name, usedNames, idx + 1)
    }));

    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        safeSheets.map((_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        ).join("") +
      '</Types>';

    const rootRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';

    const workbookXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets>' +
          safeSheets.map((s, i) =>
            `<sheet name="${xlsxEscapeXml(s.safeName)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
          ).join("") +
        '</sheets>' +
      '</workbook>';

    const workbookRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        safeSheets.map((_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
        ).join("") +
        `<Relationship Id="rId${safeSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      '</Relationships>';

    const zipEntries = [
      { name: "[Content_Types].xml", content: contentTypes },
      { name: "_rels/.rels", content: rootRels },
      { name: "xl/workbook.xml", content: workbookXml },
      { name: "xl/_rels/workbook.xml.rels", content: workbookRels },
      { name: "xl/styles.xml", content: xlsxBuildStylesXml() }
    ];

    safeSheets.forEach((s, i) => {
      zipEntries.push({
        name: `xl/worksheets/sheet${i + 1}.xml`,
        content: xlsxBuildSheetXml(s)
      });
    });

    const zipBytes = xlsxBuildZipStore(zipEntries);
    return new Blob([zipBytes], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
  };

  /**
   * Tải xuống tệp Excel (.xlsx) trực tiếp từ trình duyệt (tương thích Extension, Desktop .exe & Web PWA)
   */
  HSMC.downloadXlsx = function (filename, sheets) {
    const safeName = String(filename || "Bao_Cao_Thong_Ke.xlsx").replace(/[\\/:*?"<>|]+/g, "_");
    const finalName = safeName.toLowerCase().endsWith(".xlsx") ? safeName : (safeName + ".xlsx");
    const blob = HSMC.buildXlsxBlob(sheets);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = finalName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return { filename: finalName, size: blob.size, sheetCount: sheets.length };
  };

  function xlsxComputeProgressBucket(list) {
    const s = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
    (list || []).forEach((item) => {
      s.total++;
      const f = item.formulaStatus || "";
      if (f === HSMC.PROGRESS.OVERDUE) s.overdue++;
      else if (f === HSMC.PROGRESS.NEAR) s.near++;
      else if (f === HSMC.PROGRESS.PROCESSING) s.processing++;
      else if (f === HSMC.PROGRESS.DONE_EARLY) s.before++;
      else if (f === HSMC.PROGRESS.DONE_ONTIME) s.ontime++;
      else if (f === HSMC.PROGRESS.DONE_LATE) s.late++;
      else if (f === HSMC.PROGRESS.DONE) s.other++;
    });
    return s;
  }

  function xlsxOnTimeRate(st) {
    const resolved = st.before + st.ontime + st.late;
    return resolved > 0 ? (st.before + st.ontime) / resolved : null;
  }

  function xlsxBuildDetailSheet(sheetName, title, filterSummary, list, holidaySet, now) {
    const headers = [
      "STT", "Mã hồ sơ", "Tên thủ tục hành chính", "Lĩnh vực", "Chuyên viên",
      "Chủ hồ sơ", "Người nộp", "Số điện thoại", "Ngày tiếp nhận", "Ngày hẹn trả",
      "Ngày kết thúc", "Trạng thái (Cột L)", "Tiến độ quy trình", "Thời gian còn lại", "Trang tính nguồn"
    ];
    const lastCol = HSMC.indexToColLetter(headers.length - 1);
    const rows = [
      { height: 26, cells: [{ v: title, s: 1 }] },
      { height: 22, cells: [{ v: filterSummary, s: 2 }] },
      { height: 8, cells: [] },
      { height: 28, cells: headers.map((h) => ({ v: h, s: 3 })) }
    ];
    const items = Array.isArray(list) ? list : [];
    items.forEach((item, idx) => {
      const finished = (item.formulaStatus || "").startsWith("Hoàn thành");
      let remainText = "";
      if (finished) {
        remainText = "Đã kết thúc";
      } else {
        const dl = HSMC.formatDeadlineDisplay(item, now, holidaySet);
        remainText = dl.text + (dl.sub ? " " + dl.sub : "");
      }
      rows.push({
        cells: [
          { v: idx + 1, s: 7 },
          { v: item.maHoSo || "", s: 4, t: "s" },
          { v: item.tenThuTuc || "", s: 4 },
          { v: item.tenLinhVuc || "", s: 4 },
          { v: HSMC.getSpecialistDisplayLabel(item), s: 4 },
          { v: item.chuHoSo || "", s: 4 },
          { v: item.nguoiNop || "", s: 4 },
          { v: item.soDienThoai || "", s: 7, t: "s" },
          { v: item.ngayTiepNhan || "", s: 7, t: "s" },
          { v: item.ngayHenTra || "", s: 7, t: "s" },
          { v: item.ngayKetThuc || "", s: 7, t: "s" },
          { v: item.trangThaiHoSo || "", s: 7 },
          { v: item.formulaStatus || "", s: 7 },
          { v: remainText, s: 4 },
          { v: item.sheetName || HSMC.SHEET_NAME, s: 7 }
        ]
      });
    });
    return {
      name: sheetName,
      colWidths: [7, 22, 46, 22, 18, 26, 24, 15, 19, 19, 19, 20, 20, 28, 16],
      freezeRow: 4,
      merges: [`A1:${lastCol}1`, `A2:${lastCol}2`],
      autoFilterRef: `A4:${lastCol}${Math.max(4, rows.length)}`,
      rows
    };
  }

  function xlsxBuildStatusSummarySheet(sheetName, title, filterSummary, list) {
    const items = Array.isArray(list) ? list : [];
    const st = xlsxComputeProgressBucket(items);
    const total = st.total;
    const lockedCount = items.filter((d) => HSMC.isSpecialistEditLocked(d)).length;
    const eligibleCount = Math.max(0, total - lockedCount);
    const assigned = items.filter((d) => HSMC.isAssignedSpecialist(d)).length;
    const missing = HSMC.findMissingSpecialistDossiers(items);
    const onTime = st.before + st.ontime;
    const resolved = onTime + st.late;

    // Thành phần nhóm đã giải quyết có hạn (VD: 53 Đã trả kết quả + 33 Đã xử lý xong + 2 Đã có kết quả)
    const resolvedByColL = {};
    items.forEach((d) => {
      const s = d.formulaStatus || "";
      if (s === "Hoàn thành trước hạn" || s === "Hoàn thành đúng hạn" || s === "Hoàn thành trễ hạn") {
        const lbl = (d.trangThaiHoSo || "").trim() || "(Trống)";
        resolvedByColL[lbl] = (resolvedByColL[lbl] || 0) + 1;
      }
    });
    const resolvedBreakdown = Object.keys(resolvedByColL)
      .sort((a, b) => resolvedByColL[b] - resolvedByColL[a] || a.localeCompare(b, "vi"))
      .map((k) => `${resolvedByColL[k]} ${k}`)
      .join(" + ");

    const assignNoteParts = [`Trên ${eligibleCount} HS cần phân công (đã loại ${lockedCount} HS rút/không tiếp nhận)`];
    if (missing.total > 0) {
      assignNoteParts.push(
        missing.completedMissing.length > 0
          ? `Còn ${missing.total} HS chưa phân công (⚠️ ${missing.completedMissing.length} HS đã hoàn thành bị sót chuyên viên!)`
          : `Còn ${missing.total} HS đang xử lý / mới tiếp nhận chưa phân công`
      );
    }

    const rows = [
      { height: 26, cells: [{ v: title, s: 1 }] },
      { height: 22, cells: [{ v: filterSummary, s: 2 }] },
      { height: 8, cells: [] },
      // Bảng 1: Chỉ số tổng hợp KPI (tách riêng để không nhầm mẫu số khi cộng dọc)
      { height: 26, cells: [{ v: "STT", s: 3 }, { v: "CHỈ SỐ TỔNG HỢP (KPI)", s: 3 }, { v: "Số lượng", s: 3 }, { v: "Tỷ lệ", s: 3 }, { v: "Cơ sở tính / Ghi chú", s: 3 }] },
      { cells: [{ v: 1, s: 7 }, { v: "Tổng hồ sơ tiếp nhận (theo bộ lọc)", s: 11 }, { v: total, s: 9 }, { v: total > 0 ? 1 : 0, s: 10 }, { v: "100% hồ sơ trong phạm vi lọc", s: 4 }] },
      { cells: [{ v: 2, s: 7 }, { v: "Đã giải quyết đúng / trước hạn", s: 11 }, { v: onTime, s: 5 }, { v: resolved > 0 ? onTime / resolved : "", s: resolved > 0 ? 6 : 7 }, { v: resolved > 0 ? `Mẫu số: ${resolved} HS đã giải quyết có hạn (${resolvedBreakdown})` : "Chưa có hồ sơ giải quyết có hạn", s: 4 }] },
      { cells: [{ v: 3, s: 7 }, { v: "Đã phân công chuyên viên (thực xử lý)", s: 11 }, { v: assigned, s: 5 }, { v: eligibleCount > 0 ? assigned / eligibleCount : "", s: eligibleCount > 0 ? 6 : 7 }, { v: assignNoteParts.join(" · "), s: missing.completedMissing.length > 0 ? 12 : 4 }] },
      { height: 12, cells: [] },
      // Bảng 2: Cơ cấu 7 nhóm Tiến độ quy trình (cộng dọc = 100%)
      { height: 26, cells: [{ v: "STT", s: 3 }, { v: "CƠ CẤU TIẾN ĐỘ QUY TRÌNH (7 NHÓM)", s: 3 }, { v: "Số lượng", s: 3 }, { v: "Tỷ lệ (/Tổng)", s: 3 }, { v: "Ý nghĩa chỉ tiêu", s: 3 }] },
      { cells: [{ v: 1, s: 7 }, { v: "Hoàn thành trước hạn", s: 4 }, { v: st.before, s: 5 }, { v: total > 0 ? st.before / total : 0, s: 6 }, { v: "Ngày kết thúc trước ngày hẹn trả", s: 4 }] },
      { cells: [{ v: 2, s: 7 }, { v: "Hoàn thành đúng hạn", s: 4 }, { v: st.ontime, s: 5 }, { v: total > 0 ? st.ontime / total : 0, s: 6 }, { v: "Kết thúc đúng ngày & không quá giờ hẹn trả", s: 4 }] },
      { cells: [{ v: 3, s: 7 }, { v: "Hoàn thành trễ hạn", s: 4 }, { v: st.late, s: 5 }, { v: total > 0 ? st.late / total : 0, s: 6 }, { v: "Kết thúc sau ngày hoặc quá giờ hẹn trả", s: 4 }] },
      { cells: [{ v: 4, s: 7 }, { v: "Kết thúc khác (rút, dừng xử lý, không tiếp nhận)", s: 4 }, { v: st.other, s: 5 }, { v: total > 0 ? st.other / total : 0, s: 6 }, { v: "Không tính vào Đúng hạn % & khối lượng chuyên viên", s: 4 }] },
      { cells: [{ v: 5, s: 7 }, { v: "Đang xử lý trong hạn", s: 4 }, { v: st.processing, s: 5 }, { v: total > 0 ? st.processing / total : 0, s: 6 }, { v: "Còn trong hạn, chưa tới ngưỡng cảnh báo", s: 4 }] },
      { cells: [{ v: 6, s: 7 }, { v: "Sắp hết hạn", s: 4 }, { v: st.near, s: 5 }, { v: total > 0 ? st.near / total : 0, s: 6 }, { v: "Đạt ngưỡng cảnh báo % hoặc đến hạn hôm nay chưa quá giờ", s: 4 }] },
      { cells: [{ v: 7, s: 7 }, { v: "Hết hạn chưa giải quyết", s: 4 }, { v: st.overdue, s: st.overdue > 0 ? 12 : 5 }, { v: total > 0 ? st.overdue / total : 0, s: 6 }, { v: "Đã quá ngày/giờ hẹn trả nhưng chưa kết thúc", s: 4 }] },
      { cells: [{ v: "", s: 8 }, { v: "TỔNG CỘNG (7 NHÓM TIẾN ĐỘ)", s: 8 }, { v: total, s: 9 }, { v: total > 0 ? 1 : 0, s: 10 }, { v: "Tổng 7 nhóm khớp tuyệt đối Tổng hồ sơ tiếp nhận", s: 8 }] },
      { height: 12, cells: [] },
      // Bảng 3: Trạng thái hồ sơ (Cột L)
      { height: 26, cells: [{ v: "STT", s: 3 }, { v: "TRẠNG THÁI HỒ SƠ (CỘT L)", s: 3 }, { v: "Số lượng", s: 3 }, { v: "Tỷ lệ (/Tổng)", s: 3 }, { v: "Ghi chú phân công", s: 3 }] }
    ];

    const colLCounts = {};
    const colLMissing = {};
    items.forEach((d) => {
      const k = (d.trangThaiHoSo || "").trim() || "(Trống)";
      colLCounts[k] = (colLCounts[k] || 0) + 1;
      if (!HSMC.isSpecialistEditLocked(d) && !HSMC.isAssignedSpecialist(d)) {
        colLMissing[k] = (colLMissing[k] || 0) + 1;
      }
    });
    const colLKeys = Object.keys(colLCounts).sort((a, b) => colLCounts[b] - colLCounts[a] || a.localeCompare(b, "vi"));
    colLKeys.forEach((k, idx) => {
      const n = colLCounts[k];
      const normK = normalizeViText(k);
      let note = "";
      if (normK === "da rut ho so" || normK === "khong duoc tiep nhan") {
        note = "Đã loại khỏi khối lượng chuyên viên";
      } else if (colLMissing[k] > 0) {
        note = `Có ${colLMissing[k]} HS chưa phân công chuyên viên`;
      }
      rows.push({
        cells: [
          { v: idx + 1, s: 7 },
          { v: k, s: 4 },
          { v: n, s: 5 },
          { v: total > 0 ? n / total : 0, s: 6 },
          { v: note, s: colLMissing[k] > 0 ? 12 : 4 }
        ]
      });
    });
    rows.push({
      cells: [
        { v: "", s: 8 },
        { v: "TỔNG CỘNG (TRẠNG THÁI CỘT L)", s: 8 },
        { v: total, s: 9 },
        { v: total > 0 ? 1 : 0, s: 10 },
        { v: "", s: 8 }
      ]
    });

    return {
      name: sheetName,
      colWidths: [8, 46, 13, 14, 54],
      freezeRow: 4,
      merges: ["A1:E1", "A2:E2"],
      rows
    };
  }

  /**
   * Tạo trọn bộ 6 sheet Excel thống kê theo đúng bộ lọc đang áp dụng ở Tab Thống kê
   */
  HSMC.buildAnalyticsExcelSheets = function (opts) {
    opts = opts || {};
    const filtered = Array.isArray(opts.filtered) ? opts.filtered : [];
    const detailList = Array.isArray(opts.detailList) ? opts.detailList : filtered;
    const now = opts.now || new Date();
    const filterSummary = opts.filterSummary || ("Ngày xuất: " + HSMC.formatDateTimeVN(now.toISOString()));
    const detailFilterSummary = opts.detailFilterSummary || filterSummary;
    const onlyAssigned = opts.onlyAssigned !== false;
    const specProcFilter = opts.specialistProcFilter || "";
    const specProcSearch = (opts.specialistProcSearch || "").toLowerCase().trim();
    const holidaySet = opts.holidaySet || null;

    const sheets = [];

    // Sheet 1: Tổng quan & KPI + Trạng thái Cột L
    sheets.push(xlsxBuildStatusSummarySheet(
      "Tong_quan",
      "BÁO CÁO THỐNG KÊ TIẾN ĐỘ GIẢI QUYẾT HỒ SƠ MỘT CỬA",
      filterSummary,
      filtered
    ));

    // Sheet 2: Theo Lĩnh vực × Tiến độ
    {
      const map = {};
      const grand = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
      const keyMap = {
        "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
        "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
        "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
      };
      filtered.forEach((item) => {
        const d = item.tenLinhVuc || "Chưa xác định";
        if (!map[d]) map[d] = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
        map[d].total++;
        grand.total++;
        const k = keyMap[item.formulaStatus];
        if (k) { map[d][k]++; grand[k]++; }
      });
      const domains = Object.keys(map).sort((a, b) => map[b].total - map[a].total || a.localeCompare(b, "vi"));
      const headers = ["STT", "Tên lĩnh vực", "Tổng số", "Tỷ trọng", "Hết hạn", "Sắp hết", "Đang XL", "HT trước", "HT đúng", "HT trễ", "KT khác", "Đúng hạn %"];
      const rows = [
        { height: 26, cells: [{ v: "THỐNG KÊ THEO LĨNH VỰC × TÌNH TRẠNG TIẾN ĐỘ", s: 1 }] },
        { height: 22, cells: [{ v: filterSummary, s: 2 }] },
        { height: 8, cells: [] },
        { height: 28, cells: headers.map((h) => ({ v: h, s: 3 })) }
      ];
      domains.forEach((d, idx) => {
        const r = map[d];
        const rate = xlsxOnTimeRate(r);
        rows.push({
          cells: [
            { v: idx + 1, s: 7 }, { v: d, s: 4 }, { v: r.total, s: 5 },
            { v: grand.total > 0 ? r.total / grand.total : 0, s: 6 },
            { v: r.overdue, s: r.overdue > 0 ? 12 : 5 }, { v: r.near, s: 5 }, { v: r.processing, s: 5 },
            { v: r.before, s: 5 }, { v: r.ontime, s: 5 }, { v: r.late, s: 5 }, { v: r.other, s: 5 },
            { v: rate === null ? "" : rate, s: rate === null ? 7 : 6 }
          ]
        });
      });
      const gRate = xlsxOnTimeRate(grand);
      rows.push({
        cells: [
          { v: "", s: 8 }, { v: "TỔNG CỘNG", s: 8 }, { v: grand.total, s: 9 }, { v: grand.total > 0 ? 1 : 0, s: 10 },
          { v: grand.overdue, s: 9 }, { v: grand.near, s: 9 }, { v: grand.processing, s: 9 },
          { v: grand.before, s: 9 }, { v: grand.ontime, s: 9 }, { v: grand.late, s: 9 }, { v: grand.other, s: 9 },
          { v: gRate === null ? "" : gRate, s: gRate === null ? 8 : 10 }
        ]
      });
      sheets.push({
        name: "Theo_linh_vuc",
        colWidths: [7, 34, 12, 12, 11, 11, 11, 11, 11, 11, 11, 13],
        freezeRow: 4,
        merges: ["A1:L1", "A2:L2"],
        autoFilterRef: `A4:L${Math.max(4, rows.length - 1)}`,
        rows
      });
    }

    // Sheet 3: Theo Thủ tục hành chính
    {
      const map = {};
      const grand = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
      const keyMap = {
        "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
        "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
        "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
      };
      filtered.forEach((item) => {
        const p = item.tenThuTuc || "Chưa xác định thủ tục";
        if (!map[p]) map[p] = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
        map[p].total++;
        grand.total++;
        const k = keyMap[item.formulaStatus];
        if (k) { map[p][k]++; grand[k]++; }
      });
      const procs = Object.keys(map).sort((a, b) => map[b].total - map[a].total || a.localeCompare(b, "vi"));
      const headers = ["STT", "Tên thủ tục hành chính", "Tổng số", "Hết hạn", "Sắp hết", "Đang XL", "HT trước", "HT đúng", "HT trễ", "KT khác", "Đúng hạn %"];
      const rows = [
        { height: 26, cells: [{ v: "THỐNG KÊ TIẾN ĐỘ THEO TỪNG THỦ TỤC HÀNH CHÍNH", s: 1 }] },
        { height: 22, cells: [{ v: filterSummary, s: 2 }] },
        { height: 8, cells: [] },
        { height: 28, cells: headers.map((h) => ({ v: h, s: 3 })) }
      ];
      procs.forEach((p, idx) => {
        const r = map[p];
        const rate = xlsxOnTimeRate(r);
        rows.push({
          cells: [
            { v: idx + 1, s: 7 }, { v: p, s: 4 }, { v: r.total, s: 5 },
            { v: r.overdue, s: r.overdue > 0 ? 12 : 5 }, { v: r.near, s: 5 }, { v: r.processing, s: 5 },
            { v: r.before, s: 5 }, { v: r.ontime, s: 5 }, { v: r.late, s: 5 }, { v: r.other, s: 5 },
            { v: rate === null ? "" : rate, s: rate === null ? 7 : 6 }
          ]
        });
      });
      const gRate = xlsxOnTimeRate(grand);
      rows.push({
        cells: [
          { v: "", s: 8 }, { v: "TỔNG CỘNG", s: 8 }, { v: grand.total, s: 9 },
          { v: grand.overdue, s: 9 }, { v: grand.near, s: 9 }, { v: grand.processing, s: 9 },
          { v: grand.before, s: 9 }, { v: grand.ontime, s: 9 }, { v: grand.late, s: 9 }, { v: grand.other, s: 9 },
          { v: gRate === null ? "" : gRate, s: gRate === null ? 8 : 10 }
        ]
      });
      sheets.push({
        name: "Theo_thu_tuc",
        colWidths: [7, 56, 12, 11, 11, 11, 11, 11, 11, 11, 13],
        freezeRow: 4,
        merges: ["A1:K1", "A2:K2"],
        autoFilterRef: `A4:K${Math.max(4, rows.length - 1)}`,
        rows
      });
    }

    // Sheet 4: Theo Chuyên viên được phân công
    {
      const map = {};
      const keyMap = {
        "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
        "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
        "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
      };
      let assignedTotal = 0;
      let lockedCount = 0;
      filtered.forEach((i) => {
        if (HSMC.isSpecialistEditLocked(i)) lockedCount++;
        else if (HSMC.isAssignedSpecialist(i)) assignedTotal++;
      });
      const eligibleTotal = Math.max(0, filtered.length - lockedCount);
      const hideUnassigned = onlyAssigned && assignedTotal > 0 && !(opts.selectedSpecialist && HSMC.isNonSpecialistLabel(opts.selectedSpecialist));
      const grand = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };

      filtered.forEach((item) => {
        const assignedSpec = HSMC.getAssignedSpecialistName(item);
        if (hideUnassigned && !assignedSpec) return;
        const spec = assignedSpec || HSMC.getSpecialistDisplayLabel(item);
        if (!map[spec]) map[spec] = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
        map[spec].total++;
        grand.total++;
        const k = keyMap[item.formulaStatus];
        if (k) { map[spec][k]++; grand[k]++; }
      });
      const specs = Object.keys(map).sort((a, b) => {
        const aNon = HSMC.isNonSpecialistLabel(a);
        const bNon = HSMC.isNonSpecialistLabel(b);
        if (aNon && !bNon) return 1;
        if (bNon && !aNon) return -1;
        return map[b].total - map[a].total || a.localeCompare(b, "vi");
      });
      const headers = ["STT", "Chuyên viên phụ trách", "Tổng số", "Tỷ trọng", "Hết hạn", "Sắp hết", "Đang XL", "HT trước", "HT đúng", "HT trễ", "KT khác", "Đúng hạn %"];
      const modeNote = hideUnassigned
        ? ` · Phạm vi: Chỉ hồ sơ đã phân công thực xử lý (${assignedTotal}/${eligibleTotal} HS cần phân công; đã loại ${lockedCount} HS rút/không tiếp nhận)`
        : ` · Phạm vi: Tất cả gồm Chưa phân công & Đã rút/Không tiếp nhận (đã phân công ${assignedTotal}/${eligibleTotal})`;
      const rows = [
        { height: 26, cells: [{ v: "THỐNG KÊ LƯỢNG HỒ SƠ THEO CHUYÊN VIÊN ĐƯỢC PHÂN CÔNG", s: 1 }] },
        { height: 22, cells: [{ v: filterSummary + modeNote, s: 2 }] },
        { height: 8, cells: [] },
        { height: 28, cells: headers.map((h) => ({ v: h, s: 3 })) }
      ];
      specs.forEach((sp, idx) => {
        const r = map[sp];
        const rate = xlsxOnTimeRate(r);
        rows.push({
          cells: [
            { v: idx + 1, s: 7 }, { v: sp, s: 4 }, { v: r.total, s: 5 },
            { v: grand.total > 0 ? r.total / grand.total : 0, s: 6 },
            { v: r.overdue, s: r.overdue > 0 ? 12 : 5 }, { v: r.near, s: 5 }, { v: r.processing, s: 5 },
            { v: r.before, s: 5 }, { v: r.ontime, s: 5 }, { v: r.late, s: 5 }, { v: r.other, s: 5 },
            { v: rate === null ? "" : rate, s: rate === null ? 7 : 6 }
          ]
        });
      });
      const gRate = xlsxOnTimeRate(grand);
      rows.push({
        cells: [
          { v: "", s: 8 }, { v: "TỔNG CỘNG", s: 8 }, { v: grand.total, s: 9 }, { v: grand.total > 0 ? 1 : 0, s: 10 },
          { v: grand.overdue, s: 9 }, { v: grand.near, s: 9 }, { v: grand.processing, s: 9 },
          { v: grand.before, s: 9 }, { v: grand.ontime, s: 9 }, { v: grand.late, s: 9 }, { v: grand.other, s: 9 },
          { v: gRate === null ? "" : gRate, s: gRate === null ? 8 : 10 }
        ]
      });
      sheets.push({
        name: "Theo_chuyen_vien",
        colWidths: [7, 26, 12, 12, 11, 11, 11, 11, 11, 11, 11, 13],
        freezeRow: 4,
        merges: ["A1:L1", "A2:L2"],
        autoFilterRef: `A4:L${Math.max(4, rows.length - 1)}`,
        rows
      });
    }

    // Sheet 5: Chi tiết theo từng "Tên thủ tục hành chính" của Chuyên viên
    {
      const pairs = {};
      const keyMap = {
        "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
        "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
        "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
      };
      let assignedTotal = 0;
      filtered.forEach((i) => { if (HSMC.isAssignedSpecialist(i)) assignedTotal++; });
      const hideUnassigned =
        onlyAssigned &&
        assignedTotal > 0 &&
        !(specProcFilter && HSMC.isNonSpecialistLabel(specProcFilter)) &&
        !(opts.selectedSpecialist && HSMC.isNonSpecialistLabel(opts.selectedSpecialist));
      const grand = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };

      filtered.forEach((item) => {
        const assignedSpec = HSMC.getAssignedSpecialistName(item);
        if (hideUnassigned && !assignedSpec) return;
        const spec = assignedSpec || HSMC.getSpecialistDisplayLabel(item);
        if (specProcFilter && spec !== specProcFilter) return;
        const proc = item.tenThuTuc || "Chưa xác định thủ tục";
        if (specProcSearch && !spec.toLowerCase().includes(specProcSearch) && !proc.toLowerCase().includes(specProcSearch)) return;
        const key = spec + "\u0000" + proc;
        if (!pairs[key]) {
          pairs[key] = { specialist: spec, proc, total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
        }
        pairs[key].total++;
        grand.total++;
        const k = keyMap[item.formulaStatus];
        if (k) { pairs[key][k]++; grand[k]++; }
      });

      const list = Object.values(pairs).sort((a, b) => {
        const aNon = HSMC.isNonSpecialistLabel(a.specialist);
        const bNon = HSMC.isNonSpecialistLabel(b.specialist);
        if (aNon && !bNon) return 1;
        if (bNon && !aNon) return -1;
        return a.specialist.localeCompare(b.specialist, "vi") || (b.total - a.total) || a.proc.localeCompare(b.proc, "vi");
      });

      const headers = ["STT", "Chuyên viên", "Tên thủ tục hành chính", "Tổng số", "Hết hạn", "Sắp hết", "Đang XL", "HT trước", "HT đúng", "HT trễ", "KT khác"];
      const extraNote = (specProcFilter ? ` · Lọc CV: ${specProcFilter}` : "") + (specProcSearch ? ` · Từ khóa: "${opts.specialistProcSearch}"` : "");
      const rows = [
        { height: 26, cells: [{ v: "CHI TIẾT HỒ SƠ THEO TỪNG THỦ TỤC HÀNH CHÍNH CỦA CHUYÊN VIÊN", s: 1 }] },
        { height: 22, cells: [{ v: filterSummary + extraNote, s: 2 }] },
        { height: 8, cells: [] },
        { height: 28, cells: headers.map((h) => ({ v: h, s: 3 })) }
      ];
      list.forEach((r, idx) => {
        rows.push({
          cells: [
            { v: idx + 1, s: 7 }, { v: r.specialist, s: 4 }, { v: r.proc, s: 4 }, { v: r.total, s: 5 },
            { v: r.overdue, s: r.overdue > 0 ? 12 : 5 }, { v: r.near, s: 5 }, { v: r.processing, s: 5 },
            { v: r.before, s: 5 }, { v: r.ontime, s: 5 }, { v: r.late, s: 5 }, { v: r.other, s: 5 }
          ]
        });
      });
      rows.push({
        cells: [
          { v: "", s: 8 }, { v: "TỔNG CỘNG", s: 8 }, { v: "", s: 8 }, { v: grand.total, s: 9 },
          { v: grand.overdue, s: 9 }, { v: grand.near, s: 9 }, { v: grand.processing, s: 9 },
          { v: grand.before, s: 9 }, { v: grand.ontime, s: 9 }, { v: grand.late, s: 9 }, { v: grand.other, s: 9 }
        ]
      });
      sheets.push({
        name: "Thu_tuc_theo_CV",
        colWidths: [7, 22, 54, 12, 11, 11, 11, 11, 11, 11, 11],
        freezeRow: 4,
        merges: ["A1:K1", "A2:K2"],
        autoFilterRef: `A4:K${Math.max(4, rows.length - 1)}`,
        rows
      });
    }

    // Sheet 6: Danh sách hồ sơ chi tiết
    sheets.push(xlsxBuildDetailSheet(
      "Danh_sach_chi_tiet",
      "DANH SÁCH HỒ SƠ CHI TIẾT THEO BỘ LỌC",
      detailFilterSummary,
      detailList,
      holidaySet,
      now
    ));

    return sheets;
  };

  /**
   * Tạo tệp Excel 2 sheet cho Danh sách chi tiết đang lọc (Danh sách hồ sơ + Tổng hợp trạng thái)
   */
  HSMC.buildStatusDetailExcelSheets = function (opts) {
    opts = opts || {};
    const list = Array.isArray(opts.list) ? opts.list : [];
    const now = opts.now || new Date();
    const filterSummary = opts.filterSummary || ("Ngày xuất: " + HSMC.formatDateTimeVN(now.toISOString()));
    const holidaySet = opts.holidaySet || null;
    return [
      xlsxBuildDetailSheet("Danh_sach_ho_so", "DANH SÁCH HỒ SƠ CHI TIẾT ĐÃ LỌC", filterSummary, list, holidaySet, now),
      xlsxBuildStatusSummarySheet("Tong_hop_trang_thai", "TỔNG HỢP SỐ LƯỢNG TRẠNG THÁI HỒ SƠ THEO BỘ LỌC", filterSummary, list)
    ];
  };

  /**
   * Tạo tệp Excel 2 sheet cho danh sách hồ sơ "Chưa KQ" (thiếu file kết quả đính kèm):
   * 1. Danh_sach_Chua_KQ (kèm link xử lý Một Cửa & link tra cứu VPDT Đồng Tháp)
   * 2. Tong_hop_Chuyen_vien
   */
  HSMC.buildNoResultExcelSheets = function (opts) {
    opts = opts || {};
    const list = Array.isArray(opts.list) ? opts.list : [];
    const now = opts.now || new Date();
    const filterSummary = opts.filterSummary || ("Ngày xuất: " + HSMC.formatDateTimeVN(now.toISOString()));

    const headers = [
      "STT", "Mã hồ sơ", "Chủ hồ sơ", "Người nộp", "Số điện thoại",
      "Chuyên viên phụ trách", "Tên thủ tục hành chính", "Lĩnh vực",
      "Ngày tiếp nhận", "Ngày hẹn trả", "Trạng thái (Cột L)",
      "Link xử lý Một Cửa", "Link tra cứu VPDT"
    ];
    const lastCol = HSMC.indexToColLetter(headers.length - 1);
    const detailRows = [
      { height: 26, cells: [{ v: "DANH SÁCH HỒ SƠ CHƯA CÓ FILE KẾT QUẢ (CHƯA KQ)", s: 1 }] },
      { height: 22, cells: [{ v: filterSummary, s: 2 }] },
      { height: 8, cells: [] },
      { height: 26, cells: headers.map((h) => ({ v: h, s: 3 })) }
    ];
    list.forEach((item, idx) => {
      const specLabel = HSMC.getSpecialistDisplayLabel(item) || HSMC.UNASSIGNED_LABEL;
      const procUrl = item.maHoSo ? HSMC.buildDossierProcessingUrl(item.maHoSo) : "";
      const vpdtUrl = HSMC.buildVpdtSearchUrl(item.chuHoSo, item.nguoiNop);
      detailRows.push({
        cells: [
          { v: idx + 1, t: "n", s: 5 },
          { v: item.maHoSo || "", s: 4 },
          { v: item.chuHoSo || "", s: 4 },
          { v: item.nguoiNop || "", s: 4 },
          { v: item.soDienThoai || "", s: 5 },
          { v: specLabel, s: 4 },
          { v: item.tenThuTuc || "", s: 4 },
          { v: item.tenLinhVuc || "", s: 4 },
          { v: item.ngayTiepNhan || "", s: 5 },
          { v: item.ngayHenTra || "", s: 5 },
          { v: item.trangThaiHoSo || "", s: 5 },
          { v: procUrl, s: 4 },
          { v: vpdtUrl, s: 4 }
        ]
      });
    });

    const specMap = new Map();
    list.forEach((item) => {
      const label = HSMC.getSpecialistDisplayLabel(item) || HSMC.UNASSIGNED_LABEL;
      specMap.set(label, (specMap.get(label) || 0) + 1);
    });
    const specRowsData = Array.from(specMap.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "vi"));
    const sumHeaders = ["STT", "Chuyên viên phụ trách", "Số hồ sơ chưa có file KQ", "Tỷ lệ"];
    const sumRows = [
      { height: 26, cells: [{ v: "TỔNG HỢP HỒ SƠ CHƯA KQ THEO CHUYÊN VIÊN", s: 1 }] },
      { height: 22, cells: [{ v: filterSummary, s: 2 }] },
      { height: 8, cells: [] },
      { height: 26, cells: sumHeaders.map((h) => ({ v: h, s: 3 })) }
    ];
    specRowsData.forEach(([spec, count], idx) => {
      sumRows.push({
        cells: [
          { v: idx + 1, t: "n", s: 5 },
          { v: spec, s: 4 },
          { v: count, t: "n", s: 6 },
          { v: list.length ? count / list.length : 0, t: "n", s: 7 }
        ]
      });
    });
    sumRows.push({
      cells: [
        { v: "", s: 8 },
        { v: "TỔNG CỘNG", s: 8 },
        { v: list.length, t: "n", s: 9 },
        { v: list.length ? 1 : 0, t: "n", s: 10 }
      ]
    });

    return [
      {
        name: "Danh_sach_Chua_KQ",
        rows: detailRows,
        colWidths: [6, 22, 28, 22, 15, 22, 42, 24, 18, 18, 18, 45, 45],
        merges: [`A1:${lastCol}1`, `A2:${lastCol}2`],
        autoFilter: `A4:${lastCol}${Math.max(4, 4 + list.length)}`,
        freezeRows: 4
      },
      {
        name: "Tong_hop_Chuyen_vien",
        rows: sumRows,
        colWidths: [6, 30, 24, 12],
        merges: ["A1:D1", "A2:D2"],
        freezeRows: 4
      }
    ];
  };

  // ---------------------------------------------------------------
  // GOOGLE SHEETS API v4 - CẬP NHẬT SHEET "PHÂN CÔNG" QUA OAUTH 2.0
  // ---------------------------------------------------------------
  HSMC.formatA1SheetName = function (sheetTitle) {
    const safe = String(sheetTitle || HSMC.ASSIGNMENT_SHEET_NAME).replace(/'/g, "''");
    return `'${safe}'`;
  };

  HSMC.describeGoogleSheetsError = function (status, payload, email) {
    const emailTag = email ? ` (${email})` : "";
    let apiMsg = "";
    let apiStatus = "";
    let apiReason = "";
    if (payload && typeof payload === "object") {
      const errObj = payload.error && typeof payload.error === "object" ? payload.error : payload;
      apiMsg = String(errObj.message || "");
      apiStatus = String(errObj.status || "");
      if (Array.isArray(errObj.errors) && errObj.errors[0]) {
        apiReason = String(errObj.errors[0].reason || "");
      }
      if (!apiReason && Array.isArray(errObj.details)) {
        for (let i = 0; i < errObj.details.length; i++) {
          if (errObj.details[i] && errObj.details[i].reason) {
            apiReason = String(errObj.details[i].reason);
            break;
          }
        }
      }
    } else if (typeof payload === "string") {
      apiMsg = payload;
    }

    const joined = `${apiStatus} ${apiReason} ${apiMsg}`.toLowerCase();

    if (apiStatus === "NOT_SIGNED_IN" || apiMsg === "NOT_SIGNED_IN") {
      return "Chưa đăng nhập tài khoản Google. Vui lòng bấm 'Đăng nhập Google' để xác thực quyền chỉnh sửa.";
    }
    if (apiStatus === "TOKEN_EXPIRED" || apiMsg === "TOKEN_EXPIRED" || status === 401) {
      return `Phiên đăng nhập Google${emailTag} đã hết hạn hoặc bị thu hồi. Vui lòng bấm 'Đăng nhập Google' lại.`;
    }
    if (status === 403) {
      if (joined.includes("access_token_scope_insufficient") || joined.includes("insufficient authentication scopes")) {
        return `Tài khoản Google${emailTag} chưa cấp đủ quyền ghi Google Sheets. Vui lòng Đăng xuất rồi Đăng nhập lại và tick đồng ý quyền chỉnh sửa Google Sheets.`;
      }
      if (joined.includes("service_disabled") || joined.includes("has not been used in project") || joined.includes("it is disabled")) {
        return "Dự án Google Cloud chưa bật 'Google Sheets API'. Vui lòng vào Google Cloud Console → APIs & Services → Library → bật Google Sheets API.";
      }
      return `Tài khoản Google${emailTag} không có quyền Chỉnh sửa bảng tính này (chỉ có quyền Xem). Vui lòng đổi sang tài khoản Google được cấp quyền 'Người chỉnh sửa' hoặc nhờ chủ file chia sẻ quyền chỉnh sửa.`;
    }
    if (status === 404) {
      return `Không tìm thấy bảng tính Google Sheet hoặc tài khoản Google${emailTag} không được chia sẻ quyền truy cập tệp này.`;
    }
    if (status === 429) {
      return "Google Sheets API đang giới hạn tần suất yêu cầu. Vui lòng đợi vài giây rồi thử lại.";
    }
    if (status >= 500) {
      return "Máy chủ Google Sheets đang tạm bận (HTTP " + status + "). Vui lòng thử lại sau giây lát.";
    }
    return apiMsg ? `Lỗi Google Sheets API (${status || "?"}): ${apiMsg}` : `Lỗi Google Sheets API (HTTP ${status || "?"}).`;
  };

  function resolveAssignmentTabFromMetadata(metaData, targetSheetName) {
    const sheets = metaData && Array.isArray(metaData.sheets) ? metaData.sheets : [];
    const targetTrim = String(targetSheetName || HSMC.ASSIGNMENT_SHEET_NAME).trim();
    const targetNorm = normalizeViText(targetTrim);

    let found = null;
    for (let i = 0; i < sheets.length; i++) {
      const props = sheets[i] && sheets[i].properties;
      if (!props || !props.title) continue;
      if (props.title === targetTrim || props.title.trim() === targetTrim) {
        found = props;
        break;
      }
    }
    if (!found && targetNorm) {
      for (let i = 0; i < sheets.length; i++) {
        const props = sheets[i] && sheets[i].properties;
        if (!props || !props.title) continue;
        if (normalizeViText(props.title) === targetNorm) {
          found = props;
          break;
        }
      }
    }
    return found;
  }

  /**
   * Kiểm tra nhanh kết nối Google Sheets API v4 với tài khoản Google đang đăng nhập
   * và xác nhận có tồn tại tab "Phân công" trong file Google Sheet.
   */
  HSMC.checkAssignmentSheetAccess = async function (params, sheetsRequestFn) {
    params = params || {};
    const sheetId = params.sheetId || HSMC.getSheetId(params.sheetUrl);
    if (!sheetId) throw new Error("Đường link Google Sheet chưa hợp lệ.");
    const assignSheetName = String(params.assignSheetName || HSMC.ASSIGNMENT_SHEET_NAME).trim();
    if (!assignSheetName) throw new Error("Chưa cấu hình tên Sheet phân công trong Cài đặt.");

    const metaRes = await sheetsRequestFn({
      method: "GET",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=properties.title,sheets.properties(sheetId,title,gridProperties)`
    });
    if (!metaRes || !metaRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(metaRes ? metaRes.status : 0, metaRes ? metaRes.data : null, metaRes ? metaRes.email : ""));
      err.status = metaRes ? metaRes.status : 0;
      throw err;
    }

    const tabProps = resolveAssignmentTabFromMetadata(metaRes.data, assignSheetName);
    return {
      ok: true,
      spreadsheetTitle: (metaRes.data && metaRes.data.properties && metaRes.data.properties.title) || "",
      assignmentTabFound: !!tabProps,
      assignmentTabTitle: tabProps ? tabProps.title : "",
      rowCount: tabProps && tabProps.gridProperties ? tabProps.gridProperties.rowCount : 0,
      email: metaRes.email || ""
    };
  };

  /**
   * Cập nhật chuyên viên được phân công cho một mã hồ sơ trực tiếp lên Sheet "Phân công" qua Google Sheets API v4.
   * Quy tắc bảo toàn dữ liệu:
   * - Khóa cập nhật đối với hồ sơ "Đã rút hồ sơ" / "Không được tiếp nhận".
   * - Nếu mã hồ sơ đã tồn tại ở Cột B (kể cả dòng đang trống Cột C) → ghi đè Cột C đúng dòng đó (hỗ trợ xóa trắng "").
   * - Nếu mã hồ sơ chưa tồn tại ở Cột B → thêm dòng mới ở cuối, CHỈ ghi Cột B và Cột C (KHÔNG ghi Cột A để bảo toàn ARRAYFORMULA STT).
   * - Luôn dùng valueInputOption=RAW để tránh formula injection.
   */
  HSMC.updateAssignmentInGoogleSheet = async function (params, sheetsRequestFn) {
    params = params || {};
    if (params.item && HSMC.isSpecialistEditLocked(params.item)) {
      const reason = HSMC.getSpecialistEditLockReason(params.item);
      throw new Error(`Đã khóa chỉnh sửa phân công đối với hồ sơ có trạng thái "${reason}".`);
    }

    const sheetId = params.sheetId || HSMC.getSheetId(params.sheetUrl);
    if (!sheetId) throw new Error("Chưa cấu hình đường link Google Sheet hợp lệ.");

    const maHoSo = String(params.maHoSo || (params.item && params.item.maHoSo) || "").trim();
    if (!maHoSo) throw new Error("Không xác định được Mã hồ sơ cần cập nhật.");

    const assignSheetName = String(
      params.assignSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : params.assignSheetName
    ).trim();
    if (!assignSheetName) {
      throw new Error('Tên Sheet phân công đang để trống. Vui lòng nhập tên Sheet (VD: "Phân công") trong tab Cài đặt.');
    }

    let cleanedSpecialist = params.newSpecialist ? HSMC.normalizeSpecialistName(params.newSpecialist) : "";
    if (cleanedSpecialist && normalizeViText(cleanedSpecialist) === normalizeViText(HSMC.UNASSIGNED_LABEL)) {
      cleanedSpecialist = "";
    }

    // Bước 1: Đọc metadata bảng tính để lấy đúng tên tab (khớp dấu/khoảng trắng) và giới hạn số dòng
    const metaRes = await sheetsRequestFn({
      method: "GET",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=properties.title,sheets.properties(sheetId,title,gridProperties)`
    });
    if (!metaRes || !metaRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(metaRes ? metaRes.status : 0, metaRes ? metaRes.data : null, metaRes ? metaRes.email : ""));
      err.status = metaRes ? metaRes.status : 0;
      throw err;
    }

    const tabProps = resolveAssignmentTabFromMetadata(metaRes.data, assignSheetName);
    if (!tabProps) {
      throw new Error(`Không tìm thấy trang tính "${assignSheetName}" trong tệp Google Sheet. Hãy kiểm tra lại tên tab trong tab Cài đặt.`);
    }

    const resolvedTitle = tabProps.title;
    const sheetNumericId = tabProps.sheetId;
    const gridRowCount = (tabProps.gridProperties && Number(tabProps.gridProperties.rowCount)) || 1000;
    const a1Sheet = HSMC.formatA1SheetName(resolvedTitle);

    const cfgCodeCol = String(params.codeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol).trim().toUpperCase() || "B";
    const cfgAssigneeCol = String(params.assigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol).trim().toUpperCase() || "C";
    const maxColIdx = Math.max(5, HSMC.colLetterToIndex(cfgCodeCol), HSMC.colLetterToIndex(cfgAssigneeCol));
    const readEndCol = HSMC.indexToColLetter(maxColIdx) || "F";

    // Bước 2: Đọc dữ liệu hiện có của tab "Phân công" để dò cột chuẩn và tìm đúng dòng chứa Mã hồ sơ
    const readRange = `${a1Sheet}!A:${readEndCol}`;
    const valuesRes = await sheetsRequestFn({
      method: "GET",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(readRange)}?majorDimension=ROWS`
    });
    if (!valuesRes || !valuesRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(valuesRes ? valuesRes.status : 0, valuesRes ? valuesRes.data : null, valuesRes ? valuesRes.email : ""));
      err.status = valuesRes ? valuesRes.status : 0;
      throw err;
    }

    const rows = (valuesRes.data && Array.isArray(valuesRes.data.values)) ? valuesRes.data.values : [];
    const det = HSMC.detectAssignmentHeader(rows);
    const customCodeIdx = HSMC.colLetterToIndex(cfgCodeCol);
    const customAssigneeIdx = HSMC.colLetterToIndex(cfgAssigneeCol);

    const useCustomCode = customCodeIdx >= 0 && (cfgCodeCol !== "B" || !det.foundHeader);
    const useCustomAssignee = customAssigneeIdx >= 0 && (cfgAssigneeCol !== "C" || !det.foundHeader);

    const codeIdx = useCustomCode ? customCodeIdx : det.codeIdx;
    const assigneeIdx = useCustomAssignee ? customAssigneeIdx : det.assigneeIdx;
    const codeColLetter = HSMC.indexToColLetter(codeIdx) || "B";
    const assigneeColLetter = HSMC.indexToColLetter(assigneeIdx) || "C";
    const startRow = det.foundHeader ? det.headerRowIdx + 1 : (rows.length > 0 && looksLikeDossierHeader(rows[0]) ? 1 : 0);

    // Bước 3: Quét toàn bộ Cột Mã hồ sơ (kể cả những dòng đang trống Cột Chuyên viên)
    const targetNormCode = HSMC.normalizeDossierCode(maHoSo);
    const matchedRows = [];
    let lastDataRow = startRow; // 1-based: ít nhất sau dòng tiêu đề

    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      const cellCode = codeIdx >= 0 && codeIdx < row.length ? String(row[codeIdx] || "").trim() : "";
      const cellAssignee = assigneeIdx >= 0 && assigneeIdx < row.length ? String(row[assigneeIdx] || "").trim() : "";
      if (cellCode || cellAssignee) {
        lastDataRow = r + 1;
      }
      if (cellCode && HSMC.normalizeDossierCode(cellCode) === targetNormCode) {
        matchedRows.push(r + 1);
      }
    }

    // Bước 4A: Mã hồ sơ đã có trong Sheet "Phân công" → cập nhật đè Cột Chuyên viên đúng dòng đó
    if (matchedRows.length > 0) {
      const dataUpdates = matchedRows.map((rowNum) => ({
        range: `${a1Sheet}!${assigneeColLetter}${rowNum}`,
        majorDimension: "ROWS",
        values: [[cleanedSpecialist]]
      }));

      const writeRes = await sheetsRequestFn({
        method: "POST",
        path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
        body: JSON.stringify({
          valueInputOption: "RAW",
          data: dataUpdates
        })
      });
      if (!writeRes || !writeRes.ok) {
        const err = new Error(HSMC.describeGoogleSheetsError(writeRes ? writeRes.status : 0, writeRes ? writeRes.data : null, writeRes ? writeRes.email : ""));
        err.status = writeRes ? writeRes.status : 0;
        throw err;
      }

      return {
        ok: true,
        action: cleanedSpecialist ? "updated" : "cleared",
        sheetTitle: resolvedTitle,
        rowNumber: matchedRows[matchedRows.length - 1],
        updatedRows: matchedRows,
        codeCol: codeColLetter,
        assigneeCol: assigneeColLetter,
        specialist: cleanedSpecialist,
        email: writeRes.email || metaRes.email || ""
      };
    }

    // Bước 4B: Mã hồ sơ chưa có trong Sheet "Phân công"
    if (!cleanedSpecialist) {
      return {
        ok: true,
        action: "noop",
        sheetTitle: resolvedTitle,
        rowNumber: null,
        updatedRows: [],
        codeCol: codeColLetter,
        assigneeCol: assigneeColLetter,
        specialist: "",
        email: metaRes.email || ""
      };
    }

    const nextRow = Math.max(startRow + 1, lastDataRow + 1);
    if (nextRow > gridRowCount && typeof sheetNumericId === "number") {
      const expandRes = await sheetsRequestFn({
        method: "POST",
        path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}:batchUpdate`,
        body: JSON.stringify({
          requests: [
            {
              appendDimension: {
                sheetId: sheetNumericId,
                dimension: "ROWS",
                length: Math.max(100, nextRow - gridRowCount + 20)
              }
            }
          ]
        })
      });
      if (!expandRes || !expandRes.ok) {
        const err = new Error(HSMC.describeGoogleSheetsError(expandRes ? expandRes.status : 0, expandRes ? expandRes.data : null, expandRes ? expandRes.email : ""));
        err.status = expandRes ? expandRes.status : 0;
        throw err;
      }
    }

    // Chỉ ghi 2 ô: Cột B (Số hồ sơ) và Cột C (Phân công) — TUYỆT ĐỐI không ghi Cột A để giữ nguyên ARRAYFORMULA STT
    const appendWriteRes = await sheetsRequestFn({
      method: "POST",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
      body: JSON.stringify({
        valueInputOption: "RAW",
        data: [
          {
            range: `${a1Sheet}!${codeColLetter}${nextRow}`,
            majorDimension: "ROWS",
            values: [[maHoSo]]
          },
          {
            range: `${a1Sheet}!${assigneeColLetter}${nextRow}`,
            majorDimension: "ROWS",
            values: [[cleanedSpecialist]]
          }
        ]
      })
    });
    if (!appendWriteRes || !appendWriteRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(appendWriteRes ? appendWriteRes.status : 0, appendWriteRes ? appendWriteRes.data : null, appendWriteRes ? appendWriteRes.email : ""));
      err.status = appendWriteRes ? appendWriteRes.status : 0;
      throw err;
    }

    return {
      ok: true,
      action: "appended",
      sheetTitle: resolvedTitle,
      rowNumber: nextRow,
      updatedRows: [nextRow],
      codeCol: codeColLetter,
      assigneeCol: assigneeColLetter,
      specialist: cleanedSpecialist,
      email: appendWriteRes.email || metaRes.email || ""
    };
  };

  /**
   * Tự động đối chiếu và thêm các mã hồ sơ có trong dữ liệu chính (VD: Sheet "Nhập DL")
   * nhưng chưa có trong Sheet "Phân công" thông qua Google Sheets API v4.
   * Quy tắc bảo toàn dữ liệu:
   * - Chỉ ghi duy nhất Cột Mã hồ sơ (mặc định Cột B), TUYỆT ĐỐI không ghi Cột A (giữ nguyên ARRAYFORMULA STT).
   * - Để trống Cột Chuyên viên (mặc định Cột C) để cán bộ phân công sau.
   * - Khử trùng lặp theo normalizeDossierCode, giữ nguyên thứ tự xuất hiện.
   * - Luôn dùng valueInputOption=RAW để tránh formula injection.
   */
  HSMC.syncMissingCodesToAssignmentSheet = async function (params, sheetsRequestFn) {
    params = params || {};
    const sheetId = params.sheetId || HSMC.getSheetId(params.sheetUrl);
    if (!sheetId) throw new Error("Chưa cấu hình đường link Google Sheet hợp lệ.");

    const assignSheetName = String(
      params.assignSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : params.assignSheetName
    ).trim();
    if (!assignSheetName) {
      throw new Error('Tên Sheet phân công đang để trống. Vui lòng nhập tên Sheet (VD: "Phân công") trong tab Cài đặt.');
    }

    const sourceDossiers = Array.isArray(params.dossiers) ? params.dossiers : [];
    const sourceCodes = [];
    const seenSource = new Set();
    for (let i = 0; i < sourceDossiers.length; i++) {
      const d = sourceDossiers[i];
      const rawCode = typeof d === "string" ? d : (d && d.maHoSo);
      if (d && typeof d === "object" && d.sheetName && HSMC.isAssignmentSheetName(d.sheetName, assignSheetName)) {
        continue;
      }
      const code = String(rawCode || "").trim();
      if (!code) continue;
      const norm = HSMC.normalizeDossierCode(code);
      if (!norm || seenSource.has(norm)) continue;
      seenSource.add(norm);
      sourceCodes.push({ code, norm });
    }

    if (sourceCodes.length === 0) {
      return {
        ok: true,
        action: "noop",
        addedCount: 0,
        addedCodes: [],
        existingCount: 0,
        sheetTitle: assignSheetName
      };
    }

    // Bước 1: Đọc metadata bảng tính để lấy đúng tên tab và số dòng hiện tại
    const metaRes = await sheetsRequestFn({
      method: "GET",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=properties.title,sheets.properties(sheetId,title,gridProperties)`
    });
    if (!metaRes || !metaRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(metaRes ? metaRes.status : 0, metaRes ? metaRes.data : null, metaRes ? metaRes.email : ""));
      err.status = metaRes ? metaRes.status : 0;
      throw err;
    }

    const tabProps = resolveAssignmentTabFromMetadata(metaRes.data, assignSheetName);
    if (!tabProps) {
      throw new Error(`Không tìm thấy trang tính "${assignSheetName}" trong tệp Google Sheet. Hãy kiểm tra lại tên tab trong tab Cài đặt.`);
    }

    const resolvedTitle = tabProps.title;
    const sheetNumericId = tabProps.sheetId;
    const gridRowCount = (tabProps.gridProperties && Number(tabProps.gridProperties.rowCount)) || 1000;
    const a1Sheet = HSMC.formatA1SheetName(resolvedTitle);

    const cfgCodeCol = String(params.codeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol).trim().toUpperCase() || "B";
    const cfgAssigneeCol = String(params.assigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol).trim().toUpperCase() || "C";
    const maxColIdx = Math.max(5, HSMC.colLetterToIndex(cfgCodeCol), HSMC.colLetterToIndex(cfgAssigneeCol));
    const readEndCol = HSMC.indexToColLetter(maxColIdx) || "F";

    // Bước 2: Đọc dữ liệu hiện có của tab "Phân công"
    const readRange = `${a1Sheet}!A:${readEndCol}`;
    const valuesRes = await sheetsRequestFn({
      method: "GET",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(readRange)}?majorDimension=ROWS`
    });
    if (!valuesRes || !valuesRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(valuesRes ? valuesRes.status : 0, valuesRes ? valuesRes.data : null, valuesRes ? valuesRes.email : ""));
      err.status = valuesRes ? valuesRes.status : 0;
      throw err;
    }

    const rows = (valuesRes.data && Array.isArray(valuesRes.data.values)) ? valuesRes.data.values : [];
    const det = HSMC.detectAssignmentHeader(rows);
    const customCodeIdx = HSMC.colLetterToIndex(cfgCodeCol);
    const customAssigneeIdx = HSMC.colLetterToIndex(cfgAssigneeCol);

    const useCustomCode = customCodeIdx >= 0 && (cfgCodeCol !== "B" || !det.foundHeader);
    const useCustomAssignee = customAssigneeIdx >= 0 && (cfgAssigneeCol !== "C" || !det.foundHeader);

    const codeIdx = useCustomCode ? customCodeIdx : det.codeIdx;
    const assigneeIdx = useCustomAssignee ? customAssigneeIdx : det.assigneeIdx;
    const codeColLetter = HSMC.indexToColLetter(codeIdx) || "B";
    const startRow = det.foundHeader ? det.headerRowIdx + 1 : (rows.length > 0 && looksLikeDossierHeader(rows[0]) ? 1 : 0);

    // Bước 3: Thu thập toàn bộ mã hồ sơ đã có và xác định dòng dữ liệu cuối cùng
    const existingNormSet = new Set();
    let lastDataRow = startRow;
    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      const cellCode = codeIdx >= 0 && codeIdx < row.length ? String(row[codeIdx] || "").trim() : "";
      const cellAssignee = assigneeIdx >= 0 && assigneeIdx < row.length ? String(row[assigneeIdx] || "").trim() : "";
      if (cellCode || cellAssignee) lastDataRow = r + 1;
      if (cellCode) {
        const norm = HSMC.normalizeDossierCode(cellCode);
        if (norm) existingNormSet.add(norm);
      }
    }

    const missingCodes = [];
    for (let i = 0; i < sourceCodes.length; i++) {
      if (!existingNormSet.has(sourceCodes[i].norm)) {
        missingCodes.push(sourceCodes[i].code);
      }
    }

    if (missingCodes.length === 0) {
      return {
        ok: true,
        action: "noop",
        addedCount: 0,
        addedCodes: [],
        existingCount: existingNormSet.size,
        codeCol: codeColLetter,
        sheetTitle: resolvedTitle,
        email: metaRes.email || ""
      };
    }

    // Bước 4: Mở rộng số dòng nếu thiếu
    const startAppendRow = Math.max(startRow + 1, lastDataRow + 1);
    const endAppendRow = startAppendRow + missingCodes.length - 1;
    if (endAppendRow > gridRowCount && typeof sheetNumericId === "number") {
      const expandRes = await sheetsRequestFn({
        method: "POST",
        path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}:batchUpdate`,
        body: JSON.stringify({
          requests: [
            {
              appendDimension: {
                sheetId: sheetNumericId,
                dimension: "ROWS",
                length: Math.max(100, endAppendRow - gridRowCount + 20)
              }
            }
          ]
        })
      });
      if (!expandRes || !expandRes.ok) {
        const err = new Error(HSMC.describeGoogleSheetsError(expandRes ? expandRes.status : 0, expandRes ? expandRes.data : null, expandRes ? expandRes.email : ""));
        err.status = expandRes ? expandRes.status : 0;
        throw err;
      }
    }

    // Bước 5: Chỉ ghi Cột Mã hồ sơ (mặc định Cột B), giữ nguyên Cột A (ARRAYFORMULA STT) và để trống Cột C
    const writeRes = await sheetsRequestFn({
      method: "POST",
      path: `/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchUpdate`,
      body: JSON.stringify({
        valueInputOption: "RAW",
        data: [
          {
            range: `${a1Sheet}!${codeColLetter}${startAppendRow}:${codeColLetter}${endAppendRow}`,
            majorDimension: "ROWS",
            values: missingCodes.map((c) => [c])
          }
        ]
      })
    });
    if (!writeRes || !writeRes.ok) {
      const err = new Error(HSMC.describeGoogleSheetsError(writeRes ? writeRes.status : 0, writeRes ? writeRes.data : null, writeRes ? writeRes.email : ""));
      err.status = writeRes ? writeRes.status : 0;
      throw err;
    }

    return {
      ok: true,
      action: "appended",
      addedCount: missingCodes.length,
      addedCodes: missingCodes,
      startRow: startAppendRow,
      endRow: endAppendRow,
      codeCol: codeColLetter,
      existingCount: existingNormSet.size,
      sheetTitle: resolvedTitle,
      email: writeRes.email || metaRes.email || ""
    };
  };


  root.HSMC = HSMC;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = HSMC;
  }
})(typeof self !== "undefined" ? self : typeof window !== "undefined" ? window : globalThis);
