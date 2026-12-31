/**
 * Giao diện Web PWA: 🚨 Cảnh báo | 🔍 Tra cứu | 📊 Thống kê (bảng + biểu đồ) | ⚙️ Cài đặt | 📖 Hướng dẫn
 *
 * Chạy trên Web / Vercel: cấu hình lưu trong localStorage, danh sách hồ sơ lưu trong IndexedDB,
 * tải dữ liệu Google Sheets qua proxy /api/proxy.
 *
 * Logic tính hạn dùng chung nằm trong core.js (HSMC), biểu đồ trong charts.js (HSMCCharts).
 */
"use strict";

// Nếu trang được mở làm popup nhận phản hồi Google OAuth 2.0 → gửi token về cửa sổ cha rồi tự đóng
(function handleWebOAuthPopupCallback() {
  try {
    if (window.opener && window.opener !== window && window.location.hash &&
        (window.location.hash.includes("access_token=") || window.location.hash.includes("error="))) {
      const p = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      window.opener.postMessage({
        type: "HSMC_GOOGLE_OAUTH_CALLBACK",
        access_token: p.get("access_token") || "",
        expires_in: p.get("expires_in") || "3600",
        state: p.get("state") || "",
        error: p.get("error") || ""
      }, window.location.origin);
      try { history.replaceState(null, "", window.location.pathname); } catch (e) {}
      window.close();
    }
  } catch (e) {}
})();

let currentAlerts = [];
let allDossiers = [];
let noResultDossiers = [];
let noResultMeta = null;
let noResultSheetNameConfig = HSMC.NO_RESULT_SHEET_NAME;
let activeSelectedFields = (HSMC.DEFAULT_SELECTED_FIELDS || []).slice();
let sheetUrl = "";
let lastCheckTimeIso = null;
let lastCheckErrorMsg = null;
let checkIntervalMin = HSMC.DEFAULTS.checkInterval;
let isChecking = false;

// Cấu hình vị trí cột & giám sát quy trình từng bước
let columnMapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING);
let columnMappingDirty = false;
let scannedSheetUrl = "";
let enableStepTracking = false;
let stepDefinitions = HSMC.DEFAULT_WORKFLOW_STEPS.map((s) => Object.assign({}, s));
let detectedSheetHeaders = [];

// Tab 1: Cảnh báo
let alertFilter = "all"; // "all" | "HẾT HẠN" | "SẮP HẾT HẠN"
let alertSearch = "";
let alertSpecialist = "";

// Tab 2: Chưa KQ (thiếu file kết quả đính kèm)
let noResultSearch = "";
let noResultSpecialist = "";

// Cấu hình danh sách Sheet cần đọc
let selectedSheets = [HSMC.SHEET_NAME];
let availableSheets = [HSMC.SHEET_NAME];
let autoHolidays = [];
let autoHolidaysSource = "";
let cachedHolidaySet = null;
let lastAssignmentMeta = null;
let assignSheetNameConfig = HSMC.ASSIGNMENT_SHEET_NAME;
let assignCodeColConfig = HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol;
let assignAssigneeColConfig = HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol;

const WEB_OAUTH_SESSION_KEY = "hsmc_web_google_oauth_session";
let googleOAuthClientId = "";
let googleOAuthStatus = { signedIn: false, expired: true, email: "", name: "", redirectUri: "", expiresAt: 0 };
let webOAuthPendingState = "";
let webOAuthPendingSource = "";
let currentModalDossierCode = "";
let currentModalIsNoResult = false;
let modalSpecialistSaving = false;
let pendingExportAction = null;
let pendingExportMissingList = null;
let returnToExportMissingAfterDetail = false;

// Tab 3: Tra cứu
let lookupSearch = "";
let lookupSheet = "";
let lookupField = "";
let lookupSpecialist = "";
let lookupStatus = "";
let lookupProgress = "";
let lookupPage = 1;
const LOOKUP_PAGE_SIZE = 50;

// Tab 4: Thống kê
let analyticsDateFrom = "";
let analyticsDateTo = "";
let analyticsDateUserModified = false;
let analyticsDomain = "";
let analyticsSpecialist = "";
let analyticsSheet = "";
let analyticsMatrixViewMode = "count";
let analyticsActiveSubtab = "charts"; // "charts" | "domain" | "matrix" | "procedure" | "specialist" | "status-detail"
let analyticsSpecialistProcFilter = "";
let analyticsSpecialistProcSearch = "";
let analyticsSpecialistOnlyAssigned = true;
let analyticsStatusDetailFilter = "all";
let analyticsStatusDetailColL = "";
let analyticsStatusDetailSearch = "";
let analyticsStatusDetailDomain = "";
let analyticsStatusDetailSpecialist = "";
let analyticsStatusDetailPage = 1;
const STATUS_DETAIL_PAGE_SIZE = 50;

// Trạng thái sắp xếp cột cho 9 bảng dữ liệu (3 nhịp: mặc định cột -> đảo chiều -> mặc định ban đầu)
const tableSortState = {
  alerts: { key: null, dir: null },
  "no-result": { key: null, dir: null },
  lookup: { key: null, dir: null },
  domain: { key: null, dir: null },
  matrix: { key: null, dir: null },
  procedure: { key: null, dir: null },
  specialist: { key: null, dir: null },
  "specialist-proc": { key: null, dir: null },
  "status-detail": { key: null, dir: null }
};

const PROGRESS_SORT_RANK = {
  "Hết hạn": 1,
  "Sắp hết hạn": 2,
  "Đang xử lý": 3,
  "Hoàn thành trễ hạn": 4,
  "Hoàn thành đúng hạn": 5,
  "Hoàn thành trước hạn": 6,
  "Hoàn thành": 7
};

function compareSortValues(a, b, dir) {
  const aEmpty = a === null || a === undefined || a === "";
  const bEmpty = b === null || b === undefined || b === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  let diff;
  if (typeof a === "number" && typeof b === "number") {
    diff = a - b;
  } else {
    diff = String(a).localeCompare(String(b), "vi", { numeric: true, sensitivity: "base" });
  }
  return dir === "desc" ? -diff : diff;
}

function sortByKey(list, dir, extractor) {
  return list
    .map((item, idx) => ({ item, val: extractor(item), idx }))
    .sort((a, b) => compareSortValues(a.val, b.val, dir) || (a.idx - b.idx))
    .map((x) => x.item);
}

function getDossierSortValue(item, key) {
  if (!item) return null;
  switch (key) {
    case "maHoSo": return item.maHoSo || "";
    case "alertStatus": return item.alertStatus === "HẾT HẠN" ? 0 : item.alertStatus === "SẮP HẾT HẠN" ? 1 : 2;
    case "trangThaiHoSo": return item.trangThaiHoSo || "";
    case "remainingDays": {
      if (item.ngayHenTra) {
        const dt = HSMC.parseCustomDate(item.ngayHenTra, 23, 59, 59, item.dateOrder === "MDY");
        if (dt) return dt.getTime() - Date.now();
      }
      if (item.remainingMinutes !== null && item.remainingMinutes !== undefined) return Number(item.remainingMinutes) * 60000;
      return item.remainingDays === null || item.remainingDays === undefined ? null : Number(item.remainingDays) * 86400000;
    }
    case "tenLinhVuc": return item.tenLinhVuc || "";
    case "chuyenVien": {
      const assigned = HSMC.getAssignedSpecialistName(item);
      if (assigned) return assigned;
      const locked = HSMC.getSpecialistEditLockReason(item);
      return locked || "";
    }
    case "tenThuTuc": return item.tenThuTuc || "";
    case "citizen": return item.nguoiNop || item.chuHoSo || "";
    case "currentStep": return item.currentStep || "";
    case "formulaStatus": return PROGRESS_SORT_RANK[item.formulaStatus] || 99;
    case "ngayTiepNhan": {
      const dt = item.ngayTiepNhan ? HSMC.parseCustomDate(item.ngayTiepNhan, 0, 0, 0, item.dateOrder === "MDY") : null;
      return dt ? dt.getTime() : null;
    }
    case "ngayHenTra": {
      const dt = item.ngayHenTra ? HSMC.parseCustomDate(item.ngayHenTra, 23, 59, 59, item.dateOrder === "MDY") : null;
      return dt ? dt.getTime() : null;
    }
    default: return item[key] ?? "";
  }
}

function updateSortHeadersUI(tableId) {
  const st = tableSortState[tableId];
  if (!st) return;
  document.querySelectorAll(`th.sortable[data-sort-table="${tableId}"]`).forEach((th) => {
    const active = st.key === th.dataset.sortKey && st.dir;
    th.classList.toggle("sort-asc", active && st.dir === "asc");
    th.classList.toggle("sort-desc", active && st.dir === "desc");
    th.setAttribute("aria-sort", active ? (st.dir === "asc" ? "ascending" : "descending") : "none");
    const icon = th.querySelector(".sort-icon");
    if (icon) icon.textContent = !active ? "⇅" : st.dir === "asc" ? "▲" : "▼";
  });
  const mobileSel = document.querySelector(`select.mobile-sort-select[data-sort-table="${tableId}"]`);
  if (mobileSel) {
    const val = st.key && st.dir ? `${st.key}:${st.dir}` : "";
    if (Array.from(mobileSel.options).some((o) => o.value === val)) {
      mobileSel.value = val;
    } else if (!val) {
      mobileSel.value = "";
    }
  }
}

function applyDirectTableSort(tableId, key, dir) {
  const st = tableSortState[tableId];
  if (!st) return;
  st.key = key || null;
  st.dir = key && (dir === "asc" || dir === "desc") ? dir : null;
  updateSortHeadersUI(tableId);
  if (tableId === "alerts") renderAlertsTable();
  else if (tableId === "no-result") renderNoResultTable();
  else if (tableId === "lookup") { lookupPage = 1; renderLookupTable(); }
  else if (tableId === "status-detail") { analyticsStatusDetailPage = 1; renderStatusDetailTable(); }
}

function toggleTableSort(tableId, key, defaultDir) {
  const st = tableSortState[tableId];
  if (!st) return;
  const first = defaultDir === "desc" ? "desc" : "asc";
  const second = first === "desc" ? "asc" : "desc";
  if (st.key !== key) {
    st.key = key;
    st.dir = first;
  } else if (st.dir === first) {
    st.dir = second;
  } else {
    st.key = null;
    st.dir = null;
  }
  updateSortHeadersUI(tableId);
  if (tableId === "alerts") renderAlertsTable();
  else if (tableId === "no-result") renderNoResultTable();
  else if (tableId === "lookup") { lookupPage = 1; renderLookupTable(); }
  else if (tableId === "domain") renderDomainSummaryTable(getFilteredAnalyticsDossiers());
  else if (tableId === "matrix") renderMatrixTable(getFilteredAnalyticsDossiers());
  else if (tableId === "procedure") renderProcedureDetailTable(getFilteredAnalyticsDossiers());
  else if (tableId === "specialist") renderSpecialistSummaryTable(getFilteredAnalyticsDossiers());
  else if (tableId === "specialist-proc") renderSpecialistProcTable(getFilteredAnalyticsDossiers());
  else if (tableId === "status-detail") { analyticsStatusDetailPage = 1; renderStatusDetailTable(); }
}

// ----------------------------------------------------
// BỘ LƯU TRỮ WEB PWA (localStorage cho Config + IndexedDB cho dữ liệu hồ sơ lớn)
// ----------------------------------------------------
const WEB_STORAGE_KEY = "hsmc_web_config_v1.1";

const DossierCache = {
  _dbPromise: null,
  _getDB() {
    if (this._dbPromise) return this._dbPromise;
    this._dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === "undefined") return resolve(null);
      try {
        const req = indexedDB.open("HSMC_Web_DB", 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains("cache")) {
            db.createObjectStore("cache");
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (err) {
        resolve(null);
      }
    });
    return this._dbPromise;
  },
  async get(key) {
    try {
      const db = await this._getDB();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction("cache", "readonly");
          const req = tx.objectStore("cache").get(key);
          req.onsuccess = () => resolve(req.result !== undefined ? req.result : null);
          req.onerror = () => resolve(null);
        } catch (e) {
          resolve(null);
        }
      });
    } catch (e) {
      return null;
    }
  },
  async set(key, val) {
    try {
      const db = await this._getDB();
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction("cache", "readwrite");
          tx.objectStore("cache").put(val, key);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (e) {
          resolve(false);
        }
      });
    } catch (e) {
      return false;
    }
  }
};

const Storage = {
  _memDossiers: null,
  _memAlerts: null,
  _memNoResult: null,

  _readAll() {
    try {
      let raw = localStorage.getItem(WEB_STORAGE_KEY);

      // Dọn dẹp key phiên bản cũ nếu còn tồn tại
      try {
        const legacyKeys = ["hsmc_web_storage_v1", "hsmc_web_storage_v1.1"];
        legacyKeys.forEach((lk) => {
          const oldVal = localStorage.getItem(lk);
          if (oldVal) {
            try {
              const parsed = JSON.parse(oldVal);
              delete parsed.allDossiers;
              delete parsed.currentAlerts;
              delete parsed.noResultDossiers;
              if (!raw) {
                localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(parsed));
                raw = localStorage.getItem(WEB_STORAGE_KEY);
              }
            } catch (_) {}
            localStorage.removeItem(lk);
          }
        });
      } catch (_) {}

      if (!raw) {
        let savedUrl = "";
        try { savedUrl = localStorage.getItem("hoSoMotCua_savedSheetUrl") || ""; } catch (_) {}
        if (!savedUrl) savedUrl = HSMC.DEFAULT_SHEET_URL || "";

        const init = {
          sheetUrl: savedUrl,
          lastSheetUrl: savedUrl,
          calcMethod: HSMC.DEFAULTS.calcMethod,
          warnPercentMid: HSMC.DEFAULTS.warnPercentMid,
          warnPercentLong: HSMC.DEFAULTS.warnPercentLong,
          ruleVersion: HSMC.CALC_VERSION,
          checkInterval: HSMC.DEFAULTS.checkInterval,
          extraHolidays: HSMC.DEFAULT_EXTRA_HOLIDAYS,
          columnMapping: null,
          selectedFields: (HSMC.DEFAULT_SELECTED_FIELDS || []).slice(),
          selectedStatuses: (HSMC.DEFAULT_ACTIVE_STATUSES || []).slice(),
          enableStepTracking: false,
          stepDefinitions: HSMC.DEFAULT_WORKFLOW_STEPS.map((s) => Object.assign({}, s)),
          noResultSheetName: HSMC.NO_RESULT_SHEET_NAME,
          assignmentSheetName: HSMC.ASSIGNMENT_SHEET_NAME,
          assignmentCodeCol: HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol,
          assignmentAssigneeCol: HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol
        };
        try { localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(init)); } catch (_) {}
        return init;
      }

      const data = JSON.parse(raw);
      if (data && (data.allDossiers || data.currentAlerts || data.noResultDossiers)) {
        delete data.allDossiers;
        delete data.currentAlerts;
        delete data.noResultDossiers;
        try { localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(data)); } catch (_) {}
      }
      if (data && !data.sheetUrl && HSMC.DEFAULT_SHEET_URL) {
        data.sheetUrl = HSMC.DEFAULT_SHEET_URL;
        if (!data.lastSheetUrl) data.lastSheetUrl = HSMC.DEFAULT_SHEET_URL;
      }
      if (data && data.selectedFields === undefined && Array.isArray(HSMC.DEFAULT_SELECTED_FIELDS)) {
        data.selectedFields = HSMC.DEFAULT_SELECTED_FIELDS.slice();
      }
      if (data && data.selectedStatuses === undefined && Array.isArray(HSMC.DEFAULT_ACTIVE_STATUSES)) {
        data.selectedStatuses = HSMC.DEFAULT_ACTIVE_STATUSES.slice();
      }
      if (data && data.noResultSheetName === undefined) {
        data.noResultSheetName = HSMC.NO_RESULT_SHEET_NAME;
      }
      return data || {};
    } catch (e) {
      console.error("[WebStorage] Read error:", e);
      return {};
    }
  },

  get(keys, callback) {
    const data = this._readAll();
    if (!data.sheetUrl && !data.lastSheetUrl) {
      try {
        const u = localStorage.getItem("hoSoMotCua_savedSheetUrl");
        if (u) { data.sheetUrl = u; data.lastSheetUrl = u; }
      } catch (_) {}
    }

    const keyArr = keys ? (Array.isArray(keys) ? keys : [keys]) : Object.keys(data);
    const needsDossiers = keyArr.includes("allDossiers");
    const needsAlerts = keyArr.includes("currentAlerts");
    const needsNoResult = keyArr.includes("noResultDossiers");

    if (needsDossiers || needsAlerts || needsNoResult) {
      (async () => {
        const result = {};
        keyArr.forEach((k) => {
          if (k in data) result[k] = data[k];
        });
        if (needsDossiers) {
          if (this._memDossiers === null) {
            this._memDossiers = (await DossierCache.get("allDossiers")) || [];
          }
          result.allDossiers = this._memDossiers;
        }
        if (needsAlerts) {
          if (this._memAlerts === null) {
            this._memAlerts = (await DossierCache.get("currentAlerts")) || [];
          }
          result.currentAlerts = this._memAlerts;
        }
        if (needsNoResult) {
          if (this._memNoResult === null) {
            this._memNoResult = (await DossierCache.get("noResultDossiers")) || [];
          }
          result.noResultDossiers = this._memNoResult;
        }
        callback(result);
      })();
      return;
    }

    const result = {};
    keyArr.forEach((k) => {
      if (k in data) result[k] = data[k];
    });
    callback(result);
  },

  async set(items, callback) {
    try {
      const existing = this._readAll();
      const clone = Object.assign({}, items || {});
      const idbWrites = [];

      // Lưu allDossiers, currentAlerts & noResultDossiers vào IndexedDB & RAM, tuyệt đối không lưu vào localStorage
      if ("allDossiers" in clone) {
        this._memDossiers = Array.isArray(clone.allDossiers) ? clone.allDossiers : [];
        idbWrites.push(DossierCache.set("allDossiers", this._memDossiers));
        delete clone.allDossiers;
      }
      if ("currentAlerts" in clone) {
        this._memAlerts = Array.isArray(clone.currentAlerts) ? clone.currentAlerts : [];
        idbWrites.push(DossierCache.set("currentAlerts", this._memAlerts));
        delete clone.currentAlerts;
      }
      if ("noResultDossiers" in clone) {
        this._memNoResult = Array.isArray(clone.noResultDossiers) ? clone.noResultDossiers : [];
        idbWrites.push(DossierCache.set("noResultDossiers", this._memNoResult));
        delete clone.noResultDossiers;
      }

      if (clone.sheetUrl) {
        try { localStorage.setItem("hoSoMotCua_savedSheetUrl", clone.sheetUrl); } catch (_) {}
      }

      const merged = Object.assign({}, existing || {}, clone);
      delete merged.allDossiers;
      delete merged.currentAlerts;
      delete merged.noResultDossiers;
      localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(merged));

      if (idbWrites.length > 0) {
        await Promise.all(idbWrites).catch(() => {});
      }
    } catch (e) {
      console.error("[WebStorage] Write error:", e);
    }
    if (callback) callback();
  }
};

function storageGet(keys) {
  return new Promise((resolve) => Storage.get(keys, resolve));
}
function storageSet(items) {
  return new Promise((resolve) => Storage.set(items, resolve));
}

// ----------------------------------------------------
// TIỆN ÍCH
// ----------------------------------------------------
function escapeHtml(text) {
  if (text === null || text === undefined) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("vi-VN");
}

function showToast(message, type) {
  const box = document.getElementById("toast-container");
  if (!box) return;
  const t = document.createElement("div");
  t.className = "toast toast-" + (type || "info");
  t.textContent = message;
  box.appendChild(t);
  setTimeout(() => t.classList.add("toast-hide"), 4200);
  setTimeout(() => t.remove(), 4700);
}

/** Ngày dùng cho thống kê: Cột F → mã hồ sơ (YYMMDD) → ngày hẹn trả */
function parseItemDate(item) {
  if (!item) return null;
  const preferMDY = item.dateOrder === "MDY";
  if (item.ngayTiepNhan) {
    const d = HSMC.parseCustomDate(item.ngayTiepNhan, 0, 0, 0, preferMDY);
    if (d) return d;
  }
  if (item.maHoSo) {
    const m = item.maHoSo.match(/-(\d{2})(\d{2})(\d{2})-/);
    if (m) {
      const d = new Date(2000 + +m[1], +m[2] - 1, +m[3]);
      if (!isNaN(d.getTime()) && d.getMonth() === +m[2] - 1) return d;
    }
  }
  if (item.ngayHenTra) {
    const d = HSMC.parseCustomDate(item.ngayHenTra, 23, 59, 59, preferMDY);
    if (d) return d;
  }
  return null;
}

function getStatusBadge(status) {
  switch (status) {
    case "Hết hạn":
      return `<span class="tag tag-danger">🔴 Hết hạn</span>`;
    case "Sắp hết hạn":
    case "Sắp hết":
      return `<span class="tag tag-warning">🟡 Sắp hết</span>`;
    case "Đang xử lý":
    case "Đang XL":
      return `<span class="tag tag-info">🔵 Đang XL</span>`;
    case "Hoàn thành trước hạn":
      return `<span class="tag tag-success">🟢 HT trước</span>`;
    case "Hoàn thành đúng hạn":
      return `<span class="tag tag-success">🟢 HT đúng</span>`;
    case "Hoàn thành trễ hạn":
      return `<span class="tag tag-orange">🟠 HT trễ</span>`;
    case "Hoàn thành":
      return `<span class="tag tag-neutral">⚪ Hoàn thành</span>`;
    case "Đã trả kết quả":
    case "Đã xử lý xong":
      return `<span class="tag tag-success">${escapeHtml(status)}</span>`;
    case "Đã rút hồ sơ":
    case "Dừng xử lý":
    case "Chờ rút hồ sơ":
    case "Không được tiếp nhận":
      return `<span class="tag tag-neutral">⚪ ${escapeHtml(status)}</span>`;
    default:
      return `<span class="tag tag-neutral">${escapeHtml(status || "---")}</span>`;
  }
}

function isFinished(item) {
  return (item.formulaStatus || "").startsWith("Hoàn thành");
}

/** Đối chiếu hồ sơ với các nhóm tiến độ chuẩn ('all' = tất cả) */
function matchesStatusProgress(item, key) {
  if (!key || key === "all") return true;
  const s = item.formulaStatus || "";
  switch (key) {
    case "Hết hạn":
      return s === "Hết hạn";
    case "Sắp hết":
    case "Sắp hết hạn":
      return s === "Sắp hết hạn";
    case "Đang XL":
    case "Đang xử lý":
      return s === "Đang xử lý";
    case "HT trước":
    case "Hoàn thành trước hạn":
      return s === "Hoàn thành trước hạn";
    case "HT đúng":
    case "Hoàn thành đúng hạn":
      return s === "Hoàn thành đúng hạn";
    case "HT đúng/trước":
      return s === "Hoàn thành trước hạn" || s === "Hoàn thành đúng hạn";
    case "HT trễ":
    case "Hoàn thành trễ hạn":
      return s === "Hoàn thành trễ hạn";
    case "HT khác":
    case "Hoàn thành":
      return s === "Hoàn thành";
    case "Đã xong":
      return isFinished(item);
    default:
      return s === key || item.trangThaiHoSo === key;
  }
}

const STATUS_KEY_LABELS = {
  "all": "Tất cả",
  "Hết hạn": "Hết hạn",
  "Sắp hết": "Sắp hết hạn",
  "Đang XL": "Đang xử lý",
  "HT trước": "Hoàn thành trước hạn",
  "HT đúng": "Hoàn thành đúng hạn",
  "HT đúng/trước": "Hoàn thành đúng/trước hạn",
  "HT trễ": "Hoàn thành trễ hạn",
  "HT khác": "Kết thúc khác (rút, không tiếp nhận…)",
  "Đã xong": "Đã kết thúc (mọi loại)"
};

// ----------------------------------------------------
// TẢI & XỬ LÝ DỮ LIỆU
// ----------------------------------------------------
async function webFetchText(url) {
  const proxyUrl = "/api/proxy?url=" + encodeURIComponent(url);
  const res = await fetch(proxyUrl, { cache: "no-store" });
  if (res.status === 502 || res.status === 504) throw new Error("network");
  if (res.status === 401 || res.status === 403) {
    const err = new Error(await res.text().catch(() => ""));
    err.code = "PERMISSION_DENIED";
    throw err;
  }
  if (!res.ok) return null;
  return res.text();
}

async function fetchSheetCsvForUi(url) {
  return HSMC.fetchSheetCSV(url, webFetchText);
}

async function checkAndTriggerAlertCore(opts) {
  opts = opts || {};
  if (isChecking) return { success: false, error: "Đang cập nhật..." };
  isChecking = true;
  setRefreshBusy(true);
  try {
    const config = await storageGet([
      "sheetUrl", "lastSheetUrl", "warnPercentMid", "warnPercentLong", "ruleVersion",
      "calcMethod", "selectedFields", "selectedStatuses", "extraHolidays", "autoHolidays",
      "columnMapping", "enableStepTracking", "stepDefinitions", "selectedSheets",
      "assignmentSheetName", "assignmentCodeCol", "assignmentAssigneeCol", "autoSyncMissingCodes",
      "noResultSheetName"
    ]);
    let target = config.sheetUrl || config.lastSheetUrl || "";
    if (!target) {
      try { target = localStorage.getItem("hoSoMotCua_savedSheetUrl") || ""; } catch (_) {}
    }
    if (!target) {
      await storageSet({ sheetUrlMissing: true, currentAlerts: [], allDossiers: [], noResultDossiers: [], noResultMeta: null });
      return { success: false, error: "Chưa cấu hình link Google Sheet. Vui lòng vào Cài Đặt để nhập link." };
    }

    try {
      const rule = HSMC.resolveRuleConfig(config);
      const { allDossiers: list, alertRecords, headers, detectedMapping, assignmentMeta, noResultDossiers: nrList, noResultMeta: nrMeta } = await HSMC.runCheck(target, config, webFetchText, new Date());
      const savePayload = {
        currentAlerts: alertRecords,
        allDossiers: list,
        noResultDossiers: Array.isArray(nrList) ? nrList : [],
        noResultMeta: nrMeta || null,
        lastCheckTime: new Date().toISOString(),
        lastSheetUrl: target,
        sheetUrl: target,
        sheetUrlMissing: false,
        lastCheckError: null,
        assignmentMeta: assignmentMeta || null
      };
      if (Number(config.ruleVersion) < HSMC.CALC_VERSION || !config.ruleVersion) {
        savePayload.calcMethod = rule.calcMethod;
        savePayload.warnPercentMid = rule.warnPercentMid;
        savePayload.warnPercentLong = rule.warnPercentLong;
        savePayload.ruleVersion = HSMC.CALC_VERSION;
      }
      if (Array.isArray(headers) && headers.length > 0) savePayload.sheetHeaders = headers;
      if (!config.columnMapping && detectedMapping) savePayload.columnMapping = detectedMapping;
      await storageSet(savePayload);

      // Tự động thêm mã hồ sơ có ở "Nhập DL" nhưng chưa có ở "Phân công" (nếu bật & đã đăng nhập Google OAuth)
      let syncedMissing = 0;
      const autoSyncEnabled = config.autoSyncMissingCodes !== false;
      const curAssignSheet = config.assignmentSheetName === undefined
        ? HSMC.ASSIGNMENT_SHEET_NAME
        : String(config.assignmentSheetName || "").trim();
      if (autoSyncEnabled && curAssignSheet && googleOAuthClientId && list.length > 0 && typeof HSMC.syncMissingCodesToAssignmentSheet === "function") {
        try {
          const st = refreshWebGoogleOAuthStatus();
          if (st.signedIn && !st.expired) {
            const syncRes = await HSMC.syncMissingCodesToAssignmentSheet({
              sheetUrl: target,
              assignSheetName: curAssignSheet,
              codeCol: config.assignmentCodeCol || assignCodeColConfig,
              assigneeCol: config.assignmentAssigneeCol || assignAssigneeColConfig,
              dossiers: list
            }, callWebGoogleSheetsApi);
            if (syncRes && syncRes.addedCount > 0) {
              syncedMissing = syncRes.addedCount;
              showToast(`➕ Đã tự động thêm ${fmtNum(syncRes.addedCount)} mã hồ sơ mới vào Sheet "${syncRes.sheetTitle}" (dòng ${syncRes.startRow}–${syncRes.endRow}).`, "success");
            }
          }
        } catch (syncErr) {
          console.warn("[AutoSyncMissingCodes]", syncErr && syncErr.message ? syncErr.message : syncErr);
        }
      }

      if (opts.notify && alertRecords.length > 0) {
        const overdue = alertRecords.filter((a) => a.alertStatus === "HẾT HẠN").length;
        const msg = `Có ${overdue} hồ sơ hết hạn và ${alertRecords.length - overdue} hồ sơ sắp hết hạn cần xử lý.`;
        sendWebNotification("🏛️ Cảnh báo hồ sơ Một Cửa", msg, "hsmc-alert");
      }
      if (opts.notify && Array.isArray(nrList) && nrList.length > 0) {
        const selFields = Array.isArray(config.selectedFields) ? config.selectedFields : [];
        const nrMatched = selFields.length > 0
          ? nrList.filter((d) => selFields.includes(d.tenLinhVuc))
          : nrList;
        if (nrMatched.length > 0) {
          const nrUnassigned = nrMatched.filter((d) => !HSMC.isAssignedSpecialist(d)).length;
          const nrMsg = `Có ${fmtNum(nrMatched.length)} hồ sơ chưa có file kết quả để đính kèm kết thúc quy trình${nrUnassigned > 0 ? ` (${fmtNum(nrUnassigned)} chưa phân công CV)` : ""}.`;
          sendWebNotification("📎 Hồ sơ chưa có file kết quả (Chưa KQ)", nrMsg, "hsmc-no-result");
        }
      }
      return { success: true, count: alertRecords.length, total: list.length, noResultCount: (nrList || []).length, syncedMissing };
    } catch (err) {
      await storageSet({ lastCheckError: err.message, lastCheckTime: new Date().toISOString() });
      return { success: false, error: err.message };
    }
  } finally {
    isChecking = false;
    setRefreshBusy(false);
  }
}

function formatShortTimeVN(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const dd = String(d.getDate()).padStart(2, "0");
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mo} ${hh}:${mm}`;
}

function updateHeaderStatusLine(state, text, title) {
  [
    ["data-source-text", "header-status-msg"],
    ["data-source-text-mobile", "header-status-msg-mobile"]
  ].forEach(([wrapId, msgId]) => {
    const wrap = document.getElementById(wrapId);
    const msgEl = document.getElementById(msgId);
    if (!wrap) return;
    wrap.setAttribute("data-state", state || "idle");
    if (msgEl) msgEl.textContent = text;
    else wrap.textContent = text;
    if (title !== undefined) wrap.title = title;
  });
}

function setRefreshBusy(busy) {
  const btn = document.getElementById("btn-refresh");
  if (btn) {
    btn.disabled = busy;
    btn.innerHTML = busy
      ? `⏳<span class="btn-label"> Đang tải...</span>`
      : `🔄<span class="btn-label"> Cập nhật</span>`;
  }
  if (busy) {
    updateHeaderStatusLine("loading", "Đang kết nối Google Sheet…", "Đang đồng bộ dữ liệu mới nhất từ Google Sheet");
  }
}

async function refreshNow(opts) {
  const res = await checkAndTriggerAlertCore(opts);
  loadAllData();
  return res;
}

/** Tự động làm mới khi dữ liệu cũ hơn chu kỳ đã cài đặt hoặc phiên bản tính toán thay đổi */
function isDataStale() {
  if (!sheetUrl) return false;
  if (allDossiers && allDossiers.length > 0 && (allDossiers[0].calcVersion !== HSMC.CALC_VERSION || !("chuyenVien" in allDossiers[0]))) return true;
  if (!lastCheckTimeIso) return true;
  const t = new Date(lastCheckTimeIso).getTime();
  if (isNaN(t)) return true;
  if ((!allDossiers || allDossiers.length === 0) && !lastCheckErrorMsg) return true;
  const interval = Math.max(1, Number(checkIntervalMin) || HSMC.DEFAULTS.checkInterval);
  return Date.now() - t >= interval * 60000;
}

function startAutoRefresh() {
  setInterval(() => {
    if (!isChecking && isDataStale() && Number(checkIntervalMin) > 0) {
      refreshNow({ notify: true });
      return;
    }
    // Cập nhật hiển thị đếm ngược giờ/phút theo thời gian thực khi đang mở tab Cảnh báo
    const alertsView = document.getElementById("view-alerts");
    if (alertsView && alertsView.style.display !== "none" && currentAlerts.length > 0) {
      renderAlertsTable();
    }
  }, 60000);
}

// ----------------------------------------------------
// CHUYỂN TAB & DRAWER (Cài đặt / Hướng dẫn)
// ----------------------------------------------------
function switchSettingsSubtab(tabKey) {
  const valid = ["data", "rules", "backup", "beta"];
  const key = valid.includes(tabKey) ? tabKey : "data";
  document.querySelectorAll(".settings-subtab-btn[data-settings-tab]").forEach((btn) => {
    const active = btn.getAttribute("data-settings-tab") === key;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".settings-pane[data-settings-pane]").forEach((pane) => {
    pane.hidden = pane.getAttribute("data-settings-pane") !== key;
  });
}

function openDrawer(id) {
  const otherId = id === "view-settings" ? "view-guide" : "view-settings";
  closeDrawer(otherId);
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = "flex";
  const triggerBtnId = id === "view-settings" ? "tab-settings-btn" : "tab-guide-btn";
  const btn = document.getElementById(triggerBtnId);
  if (btn) {
    btn.classList.add("active");
    btn.setAttribute("aria-expanded", "true");
  }
  if (id === "view-settings") {
    loadSettingsIntoForm();
  } else if (id === "view-guide") {
    const body = el.querySelector(".drawer-body");
    if (body) body.scrollTo({ top: 0 });
  }
  const closeBtn = el.querySelector("[data-close-drawer]");
  if (closeBtn) closeBtn.focus();
}

function closeDrawer(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = "none";
  const triggerBtnId = id === "view-settings" ? "tab-settings-btn" : "tab-guide-btn";
  const btn = document.getElementById(triggerBtnId);
  if (btn) {
    btn.classList.remove("active");
    btn.setAttribute("aria-expanded", "false");
  }
}

function switchTab(targetTab) {
  if (targetTab === "settings") {
    openDrawer("view-settings");
    return;
  }
  if (targetTab === "guide") {
    openDrawer("view-guide");
    return;
  }
  closeDrawer("view-settings");
  closeDrawer("view-guide");

  const tabs = {
    alerts: ["tab-alerts-btn", "view-alerts"],
    "no-result": ["tab-no-result-btn", "view-no-result"],
    lookup: ["tab-lookup-btn", "view-lookup"],
    analytics: ["tab-analytics-btn", "view-analytics"]
  };
  if (!tabs[targetTab]) targetTab = "alerts";
  Object.keys(tabs).forEach((k) => {
    const [btnId, viewId] = tabs[k];
    const b = document.getElementById(btnId);
    const v = document.getElementById(viewId);
    if (b) {
      b.classList.toggle("active", k === targetTab);
      b.setAttribute("aria-selected", k === targetTab ? "true" : "false");
    }
    if (v) v.style.display = k === targetTab ? "block" : "none";
  });
  if (window.HSMCCharts) HSMCCharts.hideTip();

  if (targetTab === "no-result") renderNoResultTable();
  else if (targetTab === "lookup") renderLookupTable();
  else if (targetTab === "analytics") renderAnalytics();
  else renderAlertsTable();
}

// ----------------------------------------------------
// TAB 1: CẢNH BÁO
// ----------------------------------------------------
function getSpecialistLabel(item) {
  return HSMC.getSpecialistDisplayLabel(item);
}

function renderSpecialistBadgeHtml(item, isStrong) {
  const locked = HSMC.getSpecialistEditLockReason(item);
  if (locked) {
    return `<span class="tag tag-neutral">⚪ ${escapeHtml(locked)}</span>`;
  }
  const assigned = HSMC.getAssignedSpecialistName(item);
  if (assigned) {
    return `<span class="tag tag-primary" style="font-weight: ${isStrong ? 700 : 600};">👤 ${escapeHtml(assigned)}</span>`;
  }
  return `<span class="muted">${escapeHtml(HSMC.UNASSIGNED_LABEL)}</span>`;
}

function collectSpecialists(list) {
  const realSet = new Set();
  const fallbackSet = new Set();
  (list || []).forEach((d) => {
    const locked = HSMC.getSpecialistEditLockReason(d);
    if (locked) {
      fallbackSet.add(locked);
      return;
    }
    const s = HSMC.getAssignedSpecialistName(d);
    if (s) realSet.add(s);
    else fallbackSet.add(HSMC.UNASSIGNED_LABEL);
  });
  const sorted = Array.from(realSet).sort((a, b) => a.localeCompare(b, "vi"));
  HSMC.NON_SPECIALIST_LABELS.forEach((lbl) => {
    if (fallbackSet.has(lbl)) sorted.push(lbl);
  });
  return sorted;
}

function textMatch(item, q, withPhone) {
  if (!q) return true;
  return (
    (item.maHoSo || "").toLowerCase().includes(q) ||
    (item.chuyenVien || "").toLowerCase().includes(q) ||
    (item.tenThuTuc || "").toLowerCase().includes(q) ||
    (item.tenLinhVuc || "").toLowerCase().includes(q) ||
    (item.nguoiNop || "").toLowerCase().includes(q) ||
    (item.chuHoSo || "").toLowerCase().includes(q) ||
    (withPhone && (item.soDienThoai || "").toLowerCase().includes(q))
  );
}

function fmtPctVN(pctVal) {
  if (pctVal === null || pctVal === undefined || pctVal === "") return "";
  return String(pctVal).replace(".", ",") + "%";
}

function remainingText(item) {
  const info = HSMC.formatDeadlineDisplay(item, new Date(), cachedHolidaySet);
  if (info.tone === "muted") return `<span class="muted">${escapeHtml(info.text)}</span>`;
  const cls = info.tone === "danger" ? "text-danger" : info.tone === "warning" ? "text-warning" : "";
  const subHtml = info.sub
    ? ` <span class="cell-sub" style="color: #64748b; font-size: 11.5px; white-space: nowrap;">${escapeHtml(info.sub)}</span>`
    : "";
  return `<span class="${cls} font-semibold">${escapeHtml(info.text)}</span>${subHtml}`;
}

function renderAlertsTable() {
  const tbody = document.getElementById("alerts-tbody");
  const emptyState = document.getElementById("alerts-empty");
  tbody.innerHTML = "";
  const q = alertSearch.toLowerCase().trim();

  let filtered = currentAlerts.filter((item) => {
    if (alertFilter !== "all" && item.alertStatus !== alertFilter) return false;
    if (alertSpecialist && getSpecialistLabel(item) !== alertSpecialist) return false;
    return textMatch(item, q, false);
  });
  if (tableSortState.alerts.key && tableSortState.alerts.dir) {
    filtered = sortByKey(filtered, tableSortState.alerts.dir, (item) => getDossierSortValue(item, tableSortState.alerts.key));
  }

  emptyState.style.display = filtered.length === 0 ? "block" : "none";
  if (filtered.length === 0) {
    emptyState.querySelector(".empty-title").textContent = currentAlerts.length
      ? "Không có hồ sơ cảnh báo khớp bộ lọc."
      : "Tuyệt vời! Không có hồ sơ nào quá hạn hoặc sắp hết hạn.";
    return;
  }

  const nowRender = new Date();
  const html = filtered.map((item) => {
    const dl = HSMC.formatDeadlineDisplay(item, nowRender, cachedHolidaySet);
    const isOverdue = item.alertStatus === "HẾT HẠN" || dl.isOverdue;
    const remainCls = dl.tone === "danger" ? "text-danger" : dl.tone === "warning" ? "text-warning" : "";
    const remainSub = dl.sub
      ? ` <span class="cell-sub" style="color: #64748b; font-size: 11.5px; white-space: nowrap;">${escapeHtml(dl.sub)}</span>`
      : "";
    const remainHtml = dl.tone === "muted"
      ? `<span class="muted">${escapeHtml(dl.text)}</span>`
      : `<span class="${remainCls} font-semibold">${escapeHtml(dl.text)}</span>${remainSub}`;
    const cardTone = isOverdue ? "card-danger" : "card-warning";
    return `<tr class="dossier-card ${cardTone}">
      <td class="cell-code"><div class="cell-code-row"><button type="button" class="code" data-code="${escapeHtml(item.maHoSo)}">${escapeHtml(item.maHoSo)}</button><a href="${escapeHtml(HSMC.buildDossierSearchUrl(item.maHoSo))}" target="_blank" rel="noopener noreferrer" class="link-portal" title="Mở trực tiếp trên Một Cửa điện tử">🌐</a></div>${item.sheetName ? `<div class="cell-sub code-sheet-wrap"><span class="code-pill" style="font-size: 10px; background: #f1f5f9; color: #475569;" title="Trang tính nguồn">📑 ${escapeHtml(item.sheetName)}</span></div>` : ""}</td>
      <td class="cell-badge-top">${isOverdue ? `<span class="tag tag-danger">🔴 HẾT HẠN</span>` : `<span class="tag tag-warning">🟡 SẮP HẾT HẠN</span>`}</td>
      <td class="cell-status" data-label="Trạng thái (Cột L)">${getStatusBadge(item.trangThaiHoSo)}</td>
      <td class="cell-remain" data-label="Còn lại">${remainHtml}</td>
      <td class="cell-field" data-label="Lĩnh vực">${escapeHtml(item.tenLinhVuc || "---")}</td>
      <td class="cell-spec" data-label="Chuyên viên">${renderSpecialistBadgeHtml(item, false)}</td>
      <td class="cell-proc" title="${escapeHtml(item.tenThuTuc)}">${escapeHtml(item.tenThuTuc || "---")}</td>
      <td class="cell-date" data-label="Hẹn trả">${escapeHtml(item.ngayHenTra || "---")}</td>
      <td class="cell-action"><button type="button" class="btn btn-secondary btn-xs btn-view-detail" data-code="${escapeHtml(item.maHoSo)}">🔍 Xem</button></td>
    </tr>`;
  });
  tbody.innerHTML = html.join("");
}

function recomputeAndApplyAlertFields(selectedFields) {
  const fieldsArr = Array.isArray(selectedFields) ? selectedFields : [];
  activeSelectedFields = fieldsArr.slice();
  const nextAlerts = [];
  (allDossiers || []).forEach((item) => {
    if (item.formulaStatus === HSMC.PROGRESS.OVERDUE || item.formulaStatus === HSMC.PROGRESS.NEAR) {
      if (fieldsArr.length === 0 || fieldsArr.includes(item.tenLinhVuc)) {
        nextAlerts.push(Object.assign({}, item, {
          alertStatus: item.formulaStatus === HSMC.PROGRESS.OVERDUE ? "HẾT HẠN" : "SẮP HẾT HẠN"
        }));
      }
    }
  });
  nextAlerts.sort((a, b) => {
    if (a.alertStatus !== b.alertStatus) return a.alertStatus === "HẾT HẠN" ? -1 : 1;
    const am = a.remainingMinutes !== null && a.remainingMinutes !== undefined ? a.remainingMinutes : (a.remainingDays || 0) * 1440;
    const bm = b.remainingMinutes !== null && b.remainingMinutes !== undefined ? b.remainingMinutes : (b.remainingDays || 0) * 1440;
    return am - bm;
  });
  currentAlerts = nextAlerts;
  const expired = currentAlerts.filter((a) => a.alertStatus === "HẾT HẠN").length;
  const warning = currentAlerts.length - expired;
  const expEl = document.getElementById("badge-expired");
  const warnEl = document.getElementById("badge-warning");
  const totEl = document.getElementById("badge-total-alerts");
  const navEl = document.getElementById("nav-alert-count");
  if (expEl) expEl.textContent = `● Hết hạn: ${fmtNum(expired)}`;
  if (warnEl) warnEl.textContent = `▲ Sắp hết hạn: ${fmtNum(warning)}`;
  if (totEl) totEl.textContent = `Tổng cảnh báo: ${fmtNum(currentAlerts.length)}`;
  if (navEl) navEl.textContent = fmtNum(currentAlerts.length);
  storageSet({ selectedFields: fieldsArr, currentAlerts });
  populateLookupDropdowns();
  renderAlertsTable();
  renderNoResultTable();
}

// ----------------------------------------------------
// TAB 2: CHƯA CÓ FILE KẾT QUẢ (SHEET "CHƯA KQ")
// ----------------------------------------------------
function getNoResultByActiveFields() {
  const list = Array.isArray(noResultDossiers) ? noResultDossiers : [];
  if (!Array.isArray(activeSelectedFields) || activeSelectedFields.length === 0) {
    return list.slice();
  }
  return list.filter((item) => activeSelectedFields.includes(item.tenLinhVuc));
}

function getFilteredNoResultDossiers() {
  const base = getNoResultByActiveFields();
  const q = noResultSearch.toLowerCase().trim();
  let filtered = base.filter((item) => {
    if (noResultSpecialist && getSpecialistLabel(item) !== noResultSpecialist) return false;
    return textMatch(item, q, true);
  });
  if (tableSortState["no-result"].key && tableSortState["no-result"].dir) {
    filtered = sortByKey(filtered, tableSortState["no-result"].dir, (item) => getDossierSortValue(item, tableSortState["no-result"].key));
  }
  return filtered;
}

function renderNoResultTable() {
  const tbody = document.getElementById("nr-tbody");
  const emptyState = document.getElementById("nr-empty");
  if (!tbody || !emptyState) return;

  const nrSpecs = collectSpecialists(getNoResultByActiveFields());
  const specSel = document.getElementById("nr-filter-specialist");
  if (specSel) fillSelect(specSel, nrSpecs, "-- Tất cả Chuyên viên --", noResultSpecialist);
  if (noResultSpecialist && !nrSpecs.includes(noResultSpecialist)) noResultSpecialist = "";

  const fieldChipText = document.getElementById("nr-shared-field-text");
  if (fieldChipText) {
    if (!activeSelectedFields || activeSelectedFields.length === 0) {
      fieldChipText.textContent = "📂 Lĩnh vực: Tất cả";
    } else if (activeSelectedFields.length === 1) {
      fieldChipText.textContent = `📂 Lĩnh vực: ${activeSelectedFields[0]}`;
    } else {
      fieldChipText.textContent = `📂 Lĩnh vực: ${activeSelectedFields.length} lĩnh vực`;
    }
  }

  const byFields = getNoResultByActiveFields();
  const filtered = getFilteredNoResultDossiers();
  const unassignedCount = byFields.filter((d) => !HSMC.isAssignedSpecialist(d)).length;
  const hasEnabled = !!(noResultSheetNameConfig && String(noResultSheetNameConfig).trim());
  const isFound = !!(noResultMeta && noResultMeta.found);

  const badgeTotal = document.getElementById("nr-badge-total");
  const badgeUnassigned = document.getElementById("nr-badge-unassigned");
  const navNrBadge = document.getElementById("nav-no-result-count");
  const lastCheckEl = document.getElementById("nr-last-check-text");

  if (badgeTotal) badgeTotal.textContent = hasEnabled && isFound ? `📎 Thiếu file KQ: ${fmtNum(byFields.length)}` : "📎 Thiếu file KQ: —";
  if (badgeUnassigned) badgeUnassigned.textContent = hasEnabled && isFound ? `👤 Chưa phân công: ${fmtNum(unassignedCount)}` : "👤 Chưa phân công: —";
  if (navNrBadge) {
    navNrBadge.textContent = fmtNum(byFields.length);
    navNrBadge.style.display = hasEnabled && byFields.length > 0 ? "inline-flex" : "none";
  }
  if (lastCheckEl) {
    if (!hasEnabled) {
      lastCheckEl.textContent = 'Đã tắt theo dõi Sheet "Chưa KQ"';
    } else if (isFound) {
      const sheetLbl = (noResultMeta && noResultMeta.sheetName) || noResultSheetNameConfig;
      const totalRaw = (noResultMeta && noResultMeta.totalRaw) || noResultDossiers.length;
      lastCheckEl.textContent = `Nguồn: Sheet "${sheetLbl}" (${fmtNum(totalRaw)} dòng gốc)`;
    } else if (lastCheckTimeIso) {
      lastCheckEl.textContent = `Chưa tìm thấy tab "${noResultSheetNameConfig}"`;
    } else {
      lastCheckEl.textContent = `Nguồn: Sheet "${noResultSheetNameConfig}"`;
    }
  }

  tbody.innerHTML = "";
  if (filtered.length === 0) {
    emptyState.style.display = "block";
    const iconEl = emptyState.querySelector(".empty-icon");
    const titleEl = document.getElementById("nr-empty-title");
    const descEl = document.getElementById("nr-empty-desc");
    const setEmpty = (icon, color, title, desc) => {
      if (iconEl) iconEl.textContent = icon;
      if (titleEl) { titleEl.textContent = title; titleEl.style.color = color; }
      if (descEl) descEl.textContent = desc;
    };
    if (!hasEnabled) {
      setEmpty("⏸️", "#475569", 'Đã tắt theo dõi Sheet "Chưa KQ".', 'Bấm nút ⚙️ ở góc trên → Dữ liệu để nhập lại tên tab "Chưa KQ".');
    } else if (!sheetUrl) {
      setEmpty("⚙️", "#475569", "Chưa cấu hình liên kết Google Sheet.", "Bấm nút ⚙️ ở góc trên để dán liên kết Google Sheet.");
    } else if (lastCheckTimeIso && !isFound) {
      setEmpty("ℹ️", "#9a3412", `Chưa tìm thấy tab "${noResultSheetNameConfig}" trong Google Sheet.`, "Kiểm tra lại tên trang tính trong ⚙️ Cài đặt → Dữ liệu hoặc quyền chia sẻ công khai.");
    } else if (noResultDossiers.length > 0 && byFields.length === 0) {
      setEmpty("📂", "#1e40af", `Không có hồ sơ "Chưa KQ" thuộc lĩnh vực đang chọn (${activeSelectedFields.join(", ")}).`, `Hiện có ${fmtNum(noResultDossiers.length)} hồ sơ ở các lĩnh vực khác. Bấm "Đổi" để xem thêm.`);
    } else if (byFields.length > 0) {
      setEmpty("🔍", "#475569", "Không có hồ sơ khớp từ khóa hoặc bộ lọc chuyên viên.", "Thử xóa ô tìm kiếm hoặc chọn Tất cả Chuyên viên.");
    } else {
      setEmpty("🎉", "#16a34a", 'Hiện chưa có hồ sơ nào thiếu file kết quả trong sheet "Chưa KQ".', 'Các hồ sơ chưa có file kết quả để đính kèm kết thúc quy trình sẽ tự động hiện tại đây.');
    }
    return;
  }

  emptyState.style.display = "none";
  tbody.innerHTML = filtered.map((item, idx) => {
    const procUrl = HSMC.buildDossierProcessingUrl(item.maHoSo);
    const vpdtUrl = HSMC.buildVpdtSearchUrl(item.chuHoSo, item.nguoiNop);
    const owner = (item.chuHoSo || "").trim();
    const submitter = (item.nguoiNop || "").trim();
    const mainOwnerHtml = owner
      ? `<b>${escapeHtml(owner)}</b>`
      : (submitter ? `<b>${escapeHtml(submitter)}</b>` : `<span class="muted">---</span>`);
    const subSubmitterHtml = owner && submitter && owner !== submitter
      ? `<div class="cell-sub">Người nộp: ${escapeHtml(submitter)}</div>`
      : "";
    const phoneHtml = item.soDienThoai ? `<div class="cell-sub">📞 ${escapeHtml(item.soDienThoai)}</div>` : "";
    const vpdtHtml = vpdtUrl
      ? `<div><a href="${escapeHtml(vpdtUrl)}" target="_blank" rel="noopener noreferrer" class="link-vpdt" title="Tra cứu văn bản trên VPDT Đồng Tháp theo: ${escapeHtml(owner || submitter)}">📄 Tra cứu VPDT</a></div>`
      : "";
    return `<tr class="dossier-card card-info">
      <td class="cell-stt">${idx + 1}</td>
      <td class="cell-code"><div class="cell-code-row"><span class="card-stt-pill">#${idx + 1}</span><button type="button" class="code" data-code="${escapeHtml(item.maHoSo)}" data-no-result="1">${escapeHtml(item.maHoSo)}</button><a href="${escapeHtml(procUrl)}" target="_blank" rel="noopener noreferrer" class="link-portal" title="Mở xử lý hồ sơ trên Một Cửa điện tử (/processing)">🌐</a></div></td>
      <td class="cell-citizen" data-label="Chủ HS / Người nộp">${mainOwnerHtml}${subSubmitterHtml}${phoneHtml}${vpdtHtml}</td>
      <td class="cell-proc" title="${escapeHtml(item.tenThuTuc)}">${escapeHtml(item.tenThuTuc || "---")}</td>
      <td class="cell-field" data-label="Lĩnh vực">${escapeHtml(item.tenLinhVuc || "---")}</td>
      <td class="cell-spec" data-label="Chuyên viên">${renderSpecialistBadgeHtml(item, false)}</td>
      <td class="cell-badge-top" data-label="Trạng thái (Cột L)">${getStatusBadge(item.trangThaiHoSo)}</td>
      <td class="cell-date" data-label="Hẹn trả">${escapeHtml(item.ngayHenTra || "---")}</td>
      <td class="cell-action"><button type="button" class="btn btn-secondary btn-xs btn-view-detail" data-code="${escapeHtml(item.maHoSo)}" data-no-result="1">🔍 Xem</button></td>
    </tr>`;
  }).join("");
}

async function copyNoResultReminder() {
  const list = getFilteredNoResultDossiers();
  if (!list.length) {
    showToast("Không có hồ sơ Chưa KQ nào để sao chép.", "warning");
    return;
  }
  const bySpec = new Map();
  list.forEach((item) => {
    const label = getSpecialistLabel(item) || HSMC.UNASSIGNED_LABEL;
    if (!bySpec.has(label)) bySpec.set(label, []);
    bySpec.get(label).push(item);
  });
  const lines = [
    `📎 NHẮC ĐÍNH KÈM FILE KẾT QUẢ XỬ LÝ (CHƯA KQ) — ${fmtNum(list.length)} hồ sơ`,
    `Cập nhật: ${HSMC.formatDateTimeVN(lastCheckTimeIso || new Date().toISOString())}`,
    ""
  ];
  Array.from(bySpec.entries())
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "vi"))
    .forEach(([spec, items]) => {
      lines.push(`👤 ${spec} (${items.length} hồ sơ):`);
      items.forEach((it, idx) => {
        const procUrl = HSMC.buildDossierProcessingUrl(it.maHoSo);
        lines.push(`  ${idx + 1}. ${it.maHoSo} — ${it.tenThuTuc || "---"} | Hẹn trả: ${it.ngayHenTra || "---"} | ${procUrl}`);
      });
      lines.push("");
    });
  const text = lines.join("\n").trim();
  try {
    await navigator.clipboard.writeText(text);
    showToast(`📋 Đã sao chép danh sách nhắc (${fmtNum(list.length)} hồ sơ, ${fmtNum(bySpec.size)} chuyên viên).`, "success");
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(`📋 Đã sao chép danh sách nhắc (${fmtNum(list.length)} hồ sơ).`, "success");
  }
}

function runExportNoResultExcelNow() {
  const list = getFilteredNoResultDossiers();
  if (!list.length) {
    showToast("Không có hồ sơ Chưa KQ nào để xuất Excel.", "warning");
    return;
  }
  const now = new Date();
  const fieldLabel = activeSelectedFields.length ? activeSelectedFields.join(", ") : "Tất cả";
  const specLabel = noResultSpecialist || "Tất cả";
  const filterSummary = `Ngày xuất: ${HSMC.formatDateTimeVN(now.toISOString())} · Lĩnh vực: ${fieldLabel} · Chuyên viên: ${specLabel}${noResultSearch ? ` · Từ khóa: "${noResultSearch}"` : ""}`;
  try {
    const sheets = HSMC.buildNoResultExcelSheets({ list, now, filterSummary });
    const stamp = formatDateToYMD(now);
    const res = HSMC.downloadXlsx(`Danh_Sach_Chua_KQ_${stamp}.xlsx`, sheets);
    showToast(`📥 Đã xuất Excel "${res.filename}" (${fmtNum(list.length)} hồ sơ)!`, "success");
  } catch (err) {
    showToast("❌ Lỗi xuất Excel: " + (err && err.message ? err.message : err), "error");
  }
}

function exportNoResultExcel() {
  const list = getFilteredNoResultDossiers();
  if (!list.length) {
    showToast("Không có hồ sơ Chưa KQ nào để xuất Excel.", "warning");
    return;
  }
  checkMissingSpecialistsBeforeExport(list, runExportNoResultExcelNow);
}

// ----------------------------------------------------
// TAB 3: TRA CỨU
// ----------------------------------------------------
function fillSelect(select, values, placeholder, current) {
  select.innerHTML = "";
  const first = document.createElement("option");
  first.value = "";
  first.textContent = placeholder;
  select.appendChild(first);
  values.forEach((v) => {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = v;
    if (v === current) o.selected = true;
    select.appendChild(o);
  });
  if (current && !values.includes(current)) select.value = "";
}

function uniqueSorted(list, key) {
  return Array.from(new Set(list.map((d) => d[key]).filter(Boolean))).sort((a, b) => a.localeCompare(b, "vi"));
}

function collectDossierSheets(list) {
  const set = new Set();
  (list || []).forEach((d) => {
    if (d.sheetName) set.add(d.sheetName);
    if (Array.isArray(d.allSourceSheets)) d.allSourceSheets.forEach((s) => s && set.add(s));
  });
  if (set.size === 0) set.add(HSMC.SHEET_NAME);
  return Array.from(set).sort((a, b) => a.localeCompare(b, "vi"));
}

function populateLookupDropdowns() {
  const sheets = collectDossierSheets(allDossiers);
  const fields = uniqueSorted(allDossiers, "tenLinhVuc");
  const statuses = uniqueSorted(allDossiers, "trangThaiHoSo");
  const specialists = collectSpecialists(allDossiers);
  const alertSpecs = collectSpecialists(currentAlerts);

  fillSelect(document.getElementById("lookup-filter-sheet"), sheets, "-- Tất cả Trang tính (Sheet) --", lookupSheet);
  fillSelect(document.getElementById("lookup-filter-field"), fields, "-- Tất cả Lĩnh vực --", lookupField);
  const lookupSpecEl = document.getElementById("lookup-filter-specialist");
  if (lookupSpecEl) fillSelect(lookupSpecEl, specialists, "-- Tất cả Chuyên viên --", lookupSpecialist);
  fillSelect(document.getElementById("lookup-filter-status"), statuses, "-- Tất cả Trạng thái (Cột L) --", lookupStatus);
  const alertSpecEl = document.getElementById("alert-filter-specialist");
  if (alertSpecEl) fillSelect(alertSpecEl, alertSpecs, "-- Tất cả Chuyên viên --", alertSpecialist);

  if (!sheets.includes(lookupSheet)) lookupSheet = "";
  if (!fields.includes(lookupField)) lookupField = "";
  if (!specialists.includes(lookupSpecialist)) lookupSpecialist = "";
  if (!statuses.includes(lookupStatus)) lookupStatus = "";
  if (!alertSpecs.includes(alertSpecialist)) alertSpecialist = "";
}

function renderLookupTable() {
  const tbody = document.getElementById("lookup-tbody");
  const emptyState = document.getElementById("lookup-empty");
  const countText = document.getElementById("lookup-count-text");
  const q = lookupSearch.toLowerCase().trim();

  let filtered = allDossiers.filter((item) => {
    if (lookupSheet && item.sheetName !== lookupSheet && (!item.allSourceSheets || !item.allSourceSheets.includes(lookupSheet))) return false;
    if (lookupField && item.tenLinhVuc !== lookupField) return false;
    if (lookupSpecialist && getSpecialistLabel(item) !== lookupSpecialist) return false;
    if (lookupStatus && item.trangThaiHoSo !== lookupStatus) return false;
    if (lookupProgress && !matchesStatusProgress(item, lookupProgress)) return false;
    return textMatch(item, q, true);
  });
  if (tableSortState.lookup.key && tableSortState.lookup.dir) {
    filtered = sortByKey(filtered, tableSortState.lookup.dir, (item) => getDossierSortValue(item, tableSortState.lookup.key));
  }

  countText.textContent = `Tìm thấy ${fmtNum(filtered.length)} hồ sơ khớp điều kiện (tổng số trong hệ thống: ${fmtNum(allDossiers.length)})`;

  if (filtered.length === 0) {
    tbody.innerHTML = "";
    emptyState.style.display = "block";
    document.getElementById("lookup-pagination").style.display = "none";
    return;
  }
  emptyState.style.display = "none";
  document.getElementById("lookup-pagination").style.display = "flex";

  const totalPages = Math.ceil(filtered.length / LOOKUP_PAGE_SIZE) || 1;
  lookupPage = Math.min(Math.max(1, lookupPage), totalPages);
  document.getElementById("page-indicator").textContent = `Trang ${lookupPage} / ${totalPages}`;
  document.getElementById("btn-prev-page").disabled = lookupPage <= 1;
  document.getElementById("btn-next-page").disabled = lookupPage >= totalPages;

  const thStep = document.getElementById("th-lookup-step");
  if (thStep) thStep.style.display = enableStepTracking ? "" : "none";

  const startIdx = (lookupPage - 1) * LOOKUP_PAGE_SIZE;
  tbody.innerHTML = filtered.slice(startIdx, startIdx + LOOKUP_PAGE_SIZE).map((item, i) => {
    const submitter = (item.nguoiNop || "").trim();
    const owner = (item.chuHoSo || "").trim();
    const citizen = submitter || owner || "---";
    const ownerSub = owner && submitter && owner !== submitter
      ? `<div class="cell-sub" title="Chủ hồ sơ">Chủ HS: ${escapeHtml(owner)}</div>`
      : "";
    const phone = item.soDienThoai ? `<div class="cell-sub">📞 ${escapeHtml(item.soDienThoai)}</div>` : "";
    const stepTd = enableStepTracking
      ? `<td class="cell-step" data-label="Bước quy trình">${item.currentStep ? `<span class="tag ${item.delayedStep ? 'tag-danger' : 'tag-info'}">${escapeHtml(item.currentStep)}${item.delayedStep ? ` <span title="Trễ ở ${escapeHtml(item.delayedStep)}">⚠️</span>` : ''}</span>` : '---'}</td>`
      : "";
    let cardTone = "";
    if (item.formulaStatus === HSMC.PROGRESS.OVERDUE) cardTone = "card-danger";
    else if (item.formulaStatus === HSMC.PROGRESS.NEAR || item.formulaStatus === HSMC.PROGRESS.LATE) cardTone = "card-warning";
    else if (item.formulaStatus === HSMC.PROGRESS.ON_TIME || item.formulaStatus === HSMC.PROGRESS.EARLY) cardTone = "card-success";
    else if (item.formulaStatus === HSMC.PROGRESS.IN_PROGRESS) cardTone = "card-info";
    return `<tr class="dossier-card ${cardTone}">
      <td class="cell-stt">${startIdx + i + 1}</td>
      <td class="cell-code"><div class="cell-code-row"><span class="card-stt-pill">#${startIdx + i + 1}</span><button type="button" class="code" data-code="${escapeHtml(item.maHoSo)}">${escapeHtml(item.maHoSo)}</button><a href="${escapeHtml(HSMC.buildDossierSearchUrl(item.maHoSo))}" target="_blank" rel="noopener noreferrer" class="link-portal" title="Mở trực tiếp trên Một Cửa điện tử">🌐</a></div></td>
      <td class="cell-citizen" data-label="Người nộp / SĐT"><b>${escapeHtml(citizen)}</b>${ownerSub}${phone}</td>
      <td class="cell-proc" title="${escapeHtml(item.tenThuTuc)}">${escapeHtml(item.tenThuTuc || "---")}</td>
      <td class="cell-field" data-label="Lĩnh vực">${escapeHtml(item.tenLinhVuc || "---")}</td>
      <td class="cell-spec" data-label="Chuyên viên">${renderSpecialistBadgeHtml(item, false)}</td>
      <td class="cell-date" data-label="Hẹn trả">${escapeHtml(item.ngayHenTra || "---")}</td>
      <td class="cell-status" data-label="Trạng thái">${getStatusBadge(item.trangThaiHoSo)}</td>
      ${stepTd}
      <td class="cell-badge-top" data-label="Tiến độ">${getStatusBadge(item.formulaStatus)}</td>
      <td class="cell-action"><button type="button" class="btn btn-secondary btn-xs btn-view-detail" data-code="${escapeHtml(item.maHoSo)}">Chi tiết</button></td>
    </tr>`;
  }).join("");
}

// ----------------------------------------------------
// TAB 3: THỐNG KÊ & BÁO CÁO
// ----------------------------------------------------
function formatDateToYMD(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatYMDtoVN(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ymd;
}

function populateAnalyticsDropdowns() {
  const fields = uniqueSorted(allDossiers, "tenLinhVuc");
  if (allDossiers.some((d) => !d.tenLinhVuc) && !fields.includes("Chưa xác định")) {
    fields.push("Chưa xác định");
  }
  fillSelect(document.getElementById("analytics-domain-select"), fields, "-- Tất cả Lĩnh vực --", analyticsDomain);
  if (!fields.includes(analyticsDomain)) analyticsDomain = "";
  fillSelect(document.getElementById("status-detail-filter-domain"), fields, "-- Tất cả Lĩnh vực --", analyticsStatusDetailDomain);
  if (!fields.includes(analyticsStatusDetailDomain)) analyticsStatusDetailDomain = "";

  const sheets = collectDossierSheets(allDossiers);
  fillSelect(document.getElementById("analytics-sheet-select"), sheets, "-- Tất cả Sheet --", analyticsSheet);
  if (!sheets.includes(analyticsSheet)) analyticsSheet = "";

  const specialists = collectSpecialists(allDossiers);
  const specSel = document.getElementById("analytics-specialist-select");
  if (specSel) fillSelect(specSel, specialists, "-- Tất cả Chuyên viên --", analyticsSpecialist);
  if (!specialists.includes(analyticsSpecialist)) analyticsSpecialist = "";

  const detailSpecSel = document.getElementById("status-detail-filter-specialist");
  if (detailSpecSel) fillSelect(detailSpecSel, specialists, "-- Tất cả Chuyên viên --", analyticsStatusDetailSpecialist);
  if (!specialists.includes(analyticsStatusDetailSpecialist)) analyticsStatusDetailSpecialist = "";

  const procSpecSel = document.getElementById("specialist-proc-filter");
  if (procSpecSel) fillSelect(procSpecSel, specialists, "-- Tất cả Chuyên viên --", analyticsSpecialistProcFilter);
  if (!specialists.includes(analyticsSpecialistProcFilter)) analyticsSpecialistProcFilter = "";
}

function initAnalyticsDateRange() {
  const fromEl = document.getElementById("analytics-date-from");
  const toEl = document.getElementById("analytics-date-to");
  if (!analyticsDateUserModified) {
    if (allDossiers.length > 0) {
      let min = null, max = null;
      allDossiers.forEach((item) => {
        const d = parseItemDate(item);
        if (d) {
          if (!min || d < min) min = d;
          if (!max || d > max) max = d;
        }
      });
      if (min && max) {
        analyticsDateFrom = formatDateToYMD(min);
        analyticsDateTo = formatDateToYMD(max);
      } else {
        analyticsDateFrom = "";
        analyticsDateTo = "";
      }
    } else {
      analyticsDateFrom = "";
      analyticsDateTo = "";
    }
  }
  if (fromEl) fromEl.value = analyticsDateFrom;
  if (toEl) toEl.value = analyticsDateTo;
}

function getFilteredAnalyticsDossiers() {
  const dFrom = analyticsDateFrom ? new Date(analyticsDateFrom + "T00:00:00") : null;
  const dTo = analyticsDateTo ? new Date(analyticsDateTo + "T23:59:59.999") : null;
  const strictDateFilter = analyticsDateUserModified && (dFrom || dTo);
  return allDossiers.filter((item) => {
    if (analyticsSheet && item.sheetName !== analyticsSheet && (!item.allSourceSheets || !item.allSourceSheets.includes(analyticsSheet))) return false;
    if (analyticsDomain && (item.tenLinhVuc || "Chưa xác định") !== analyticsDomain) return false;
    if (analyticsSpecialist && getSpecialistLabel(item) !== analyticsSpecialist) return false;
    if (dFrom || dTo) {
      const d = parseItemDate(item);
      if (!d) {
        if (strictDateFilter) return false;
      } else {
        if (dFrom && d < dFrom) return false;
        if (dTo && d > dTo) return false;
      }
    }
    return true;
  });
}

function renderAnalytics() {
  populateAnalyticsDropdowns();
  initAnalyticsDateRange();
  const filtered = getFilteredAnalyticsDossiers();

  renderAnalyticsKPIs(filtered);
  const detailBase = getStatusDetailFieldFilteredDossiers(filtered);
  const forPills = analyticsStatusDetailColL
    ? detailBase.filter((i) => ((i.trangThaiHoSo || "").trim() || "(Trống)") === analyticsStatusDetailColL)
    : detailBase;
  updateStatusPillCounts(forPills);
  switchAnalyticsSubtab(analyticsActiveSubtab, filtered);
}

function renderAnalyticsKPIs(filtered) {
  const emptyBanner = document.getElementById("analytics-empty-banner");
  const kpiGrid = document.getElementById("analytics-kpi-grid");
  const hasAnyData = Array.isArray(allDossiers) && allDossiers.length > 0;
  if (emptyBanner && kpiGrid) {
    if (!hasAnyData) {
      emptyBanner.style.display = "flex";
      kpiGrid.style.display = "none";
      const titleEl = document.getElementById("analytics-empty-title");
      const descEl = document.getElementById("analytics-empty-desc");
      if (!sheetUrl) {
        if (titleEl) titleEl.textContent = "⚪ Chưa cấu hình liên kết Google Sheet";
        if (descEl) descEl.textContent = "Bấm nút ⚙️ ở góc trên để dán link Google Sheet và tải dữ liệu hồ sơ.";
      } else if (lastCheckErrorMsg) {
        if (titleEl) titleEl.textContent = "🔴 Chưa kết nối được Google Sheet";
        if (descEl) descEl.textContent = lastCheckErrorMsg;
      } else if (isChecking) {
        if (titleEl) titleEl.textContent = "⏳ Đang đồng bộ dữ liệu từ Google Sheet…";
        if (descEl) descEl.textContent = "Vui lòng đợi trong giây lát.";
      } else {
        if (titleEl) titleEl.textContent = "📭 Chưa có dữ liệu hồ sơ";
        if (descEl) descEl.textContent = "Bấm \"Tải lại ngay\" để lấy dữ liệu mới nhất từ Google Sheet.";
      }
      return;
    }
    emptyBanner.style.display = "none";
    kpiGrid.style.display = "";
  }

  const total = filtered.length;
  let onTime = 0, late = 0, processing = 0, near = 0, overdue = 0;
  filtered.forEach((item) => {
    const s = item.formulaStatus || "";
    if (s === "Hết hạn") overdue++;
    else if (s === "Sắp hết hạn") near++;
    else if (s === "Đang xử lý") processing++;
    else if (s.startsWith("Hoàn thành")) {
      if (s === "Hoàn thành trước hạn" || s === "Hoàn thành đúng hạn") onTime++;
      else if (s === "Hoàn thành trễ hạn") late++;
    }
  });
  const resolved = onTime + late;
  const onTimeRate = resolved ? ((onTime / resolved) * 100).toFixed(1).replace(".", ",") : "0";

  document.getElementById("kpi-total-records").textContent = fmtNum(total);
  document.getElementById("kpi-completed-rate").textContent = `${onTimeRate}%`;
  document.getElementById("kpi-completed-count").textContent = `${fmtNum(onTime)}/${fmtNum(resolved)} hồ sơ giải quyết đúng/trước hạn`;
  document.getElementById("kpi-processing-count").textContent = fmtNum(processing);
  document.getElementById("kpi-near-count").textContent = fmtNum(near);
  document.getElementById("kpi-overdue-count").textContent = fmtNum(overdue);
  document.getElementById("kpi-late-sub").textContent = `${fmtNum(late)} hồ sơ đã giải quyết trễ hạn`;

  const domainLabel = analyticsDomain ? analyticsDomain : "Tất cả lĩnh vực";
  const specLabel = analyticsSpecialist ? ` · CV: ${analyticsSpecialist}` : "";
  const sheetLabel = analyticsSheet ? ` · Sheet: ${analyticsSheet}` : "";
  const dateLabel = analyticsDateFrom || analyticsDateTo
    ? `${analyticsDateFrom ? formatYMDtoVN(analyticsDateFrom) : "…"} – ${analyticsDateTo ? formatYMDtoVN(analyticsDateTo) : "…"}`
    : "toàn thời gian";
  document.getElementById("kpi-total-sub").textContent = `${domainLabel}${specLabel}${sheetLabel} · ${dateLabel}`;
}

function drillAttrs(status, proc, domain, specialist) {
  return `data-drill-status="${escapeHtml(status || "all")}" data-drill-proc="${escapeHtml(proc || "")}" data-drill-domain="${escapeHtml(domain || "")}" data-drill-specialist="${escapeHtml(specialist || "")}" tabindex="0" role="button"`;
}

// Bảng 1: Theo lĩnh vực
function renderDomainSummaryTable(filtered) {
  const tbody = document.getElementById("domain-summary-tbody");
  const counts = {};
  filtered.forEach((i) => {
    const d = i.tenLinhVuc || "Chưa xác định";
    counts[d] = (counts[d] || 0) + 1;
  });
  let domains = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const total = filtered.length;
  if (tableSortState.domain.key && tableSortState.domain.dir) {
    const k = tableSortState.domain.key;
    domains = sortByKey(domains, tableSortState.domain.dir, (d) =>
      k === "domain" ? d : k === "percent" ? (total ? counts[d] / total : 0) : counts[d]
    );
  }
  document.getElementById("domain-summary-count-badge").textContent = `${domains.length} lĩnh vực`;

  if (!domains.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="cell-empty">Không có dữ liệu trong khoảng thời gian này.</td></tr>`;
    return;
  }
  const rows = domains.map((domain, idx) => {
    const n = counts[domain];
    const p = total ? (n / total) * 100 : 0;
    return `<tr class="analytics-card-row">
      <td class="cell-stt">${idx + 1}</td>
      <td class="cell-card-title"><span class="card-stt-pill">#${idx + 1}</span><b>${escapeHtml(domain)}</b></td>
      <td class="num cell-card-total" data-label="Số lượng"><span class="stat-cell-clickable" ${drillAttrs("all", "", domain)} title="Xem danh sách hồ sơ">${fmtNum(n)}</span></td>
      <td class="cell-card-bar" data-label="Tỷ lệ"><div class="visual-bar-wrap"><div class="visual-bar-track"><div class="visual-bar-fill" style="width:${Math.min(100, Math.max(1, p))}%"></div></div><span class="visual-bar-text">${p.toFixed(1).replace(".", ",")}%</span></div></td>
    </tr>`;
  });
  rows.push(`<tr class="row-total analytics-card-row"><td class="cell-stt"></td><td class="cell-card-title">TỔNG CỘNG</td><td class="num total cell-card-total" data-label="Tổng số">${fmtNum(total)}</td><td class="cell-card-bar" data-label="Tỷ lệ"><span class="visual-bar-text">100%</span></td></tr>`);
  tbody.innerHTML = rows.join("");
}

// Bảng 2: Ma trận lĩnh vực × tiến độ
const MATRIX_STATUS_KEYS = [
  ["Hết hạn", "Hết hạn", "tag-danger"],
  ["Sắp hết hạn", "Sắp hết", "tag-warning"],
  ["Đang xử lý", "Đang XL", "tag-info"],
  ["Hoàn thành trước hạn", "HT trước", "tag-success"],
  ["Hoàn thành đúng hạn", "HT đúng", "tag-success"],
  ["Hoàn thành trễ hạn", "HT trễ", "tag-orange"],
  ["Hoàn thành", "HT khác", "tag-neutral"]
];

function renderMatrixTable(filtered) {
  const tbody = document.getElementById("matrix-summary-tbody");
  const matrix = {};
  const colTotals = {};
  MATRIX_STATUS_KEYS.forEach(([k]) => (colTotals[k] = 0));
  filtered.forEach((item) => {
    const domain = item.tenLinhVuc || "Chưa xác định";
    const s = item.formulaStatus;
    if (!matrix[domain]) {
      matrix[domain] = { total: 0 };
      MATRIX_STATUS_KEYS.forEach(([k]) => (matrix[domain][k] = 0));
    }
    if (s in colTotals) {
      matrix[domain][s]++;
      colTotals[s]++;
    }
    matrix[domain].total++;
  });
  let domains = Object.keys(matrix).sort((a, b) => matrix[b].total - matrix[a].total);
  if (tableSortState.matrix.key && tableSortState.matrix.dir) {
    const k = tableSortState.matrix.key;
    domains = sortByKey(domains, tableSortState.matrix.dir, (d) => {
      if (k === "domain") return d;
      if (k === "total") return matrix[d].total;
      const v = matrix[d][k] || 0;
      return analyticsMatrixViewMode === "percent" ? (matrix[d].total ? v / matrix[d].total : 0) : v;
    });
  }
  if (!domains.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="cell-empty">Không có dữ liệu trong khoảng thời gian này.</td></tr>`;
    return;
  }
  const grand = filtered.length;
  const cell = (val, rowTotal, statusKey, cls, domain) => {
    if (!val) return `<td class="center muted">-</td>`;
    const display = analyticsMatrixViewMode === "percent" ? `${((val / rowTotal) * 100).toFixed(1).replace(".", ",")}%` : fmtNum(val);
    return `<td class="center"><span class="stat-cell-clickable tag ${cls}" ${drillAttrs(statusKey, "", domain)} title="Xem danh sách">${display}</span></td>`;
  };
  const rows = domains.map((domain) => {
    const r = matrix[domain];
    return `<tr><td><b>${escapeHtml(domain)}</b></td>${MATRIX_STATUS_KEYS.map(([k, key, cls]) => cell(r[k], r.total, key, cls, domain)).join("")}
      <td class="num"><span class="stat-cell-clickable" ${drillAttrs("all", "", domain)}>${fmtNum(r.total)}</span></td></tr>`;
  });
  rows.push(`<tr class="row-total"><td>TỔNG CỘNG</td>${MATRIX_STATUS_KEYS.map(([k, key]) => {
    const v = colTotals[k];
    if (!v) return `<td class="center muted">-</td>`;
    const display = analyticsMatrixViewMode === "percent" ? `${((v / grand) * 100).toFixed(1).replace(".", ",")}%` : fmtNum(v);
    return `<td class="center"><span class="stat-cell-clickable" ${drillAttrs(key, "", "")}>${display}</span></td>`;
  }).join("")}<td class="num total"><span class="stat-cell-clickable" ${drillAttrs("all", "", "")}>${fmtNum(grand)}</span></td></tr>`);
  tbody.innerHTML = rows.join("");
}

// Bảng 3: Chi tiết theo thủ tục
function renderProcedureDetailTable(filtered) {
  const tbody = document.getElementById("procedure-summary-tbody");
  document.getElementById("procedure-selected-domain-text").textContent = analyticsDomain ? `Lĩnh vực: ${analyticsDomain}` : "Tất cả lĩnh vực";

  const stats = {};
  const keyMap = {
    "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
    "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
    "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
  };
  filtered.forEach((item) => {
    const p = item.tenThuTuc || "Chưa xác định thủ tục";
    if (!stats[p]) stats[p] = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
    stats[p].total++;
    const k = keyMap[item.formulaStatus];
    if (k) stats[p][k]++;
  });
  let procs = Object.keys(stats).sort((a, b) => stats[b].total - stats[a].total);
  if (tableSortState.procedure.key && tableSortState.procedure.dir) {
    const k = tableSortState.procedure.key;
    procs = sortByKey(procs, tableSortState.procedure.dir, (p) => (k === "proc" ? p : (stats[p][k] || 0)));
  }
  document.getElementById("procedure-count-badge").textContent = `${procs.length} thủ tục`;
  if (!procs.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="cell-empty">Không có dữ liệu trong lĩnh vực hoặc thời gian đã chọn.</td></tr>`;
    return;
  }
  const cols = [
    ["overdue", "Hết hạn", "tag-danger"], ["near", "Sắp hết", "tag-warning"], ["processing", "Đang XL", "tag-info"],
    ["before", "HT trước", "tag-success"], ["ontime", "HT đúng", "tag-success"], ["late", "HT trễ", "tag-orange"],
    ["other", "HT khác", "tag-neutral"]
  ];
  tbody.innerHTML = procs.map((p, idx) => {
    const st = stats[p];
    return `<tr class="analytics-card-row">
      <td class="cell-stt">${idx + 1}</td>
      <td class="cell-proc-wide cell-card-title" title="${escapeHtml(p)}"><span class="card-stt-pill">#${idx + 1}</span><b>${escapeHtml(p)}</b></td>
      <td class="num cell-card-total" data-label="Tổng"><span class="stat-cell-clickable" ${drillAttrs("all", p, "")}>${fmtNum(st.total)}</span></td>
      ${cols.map(([k, key, cls]) => st[k] > 0
        ? `<td class="center cell-card-stat" data-label="${escapeHtml(key)}"><span class="stat-cell-clickable tag ${cls}" ${drillAttrs(key, p, "")}><span class="mobile-chip-label">${escapeHtml(key)}: </span>${fmtNum(st[k])}</span></td>`
        : `<td class="center muted cell-card-stat is-zero-cell" data-label="${escapeHtml(key)}">-</td>`).join("")}
    </tr>`;
  }).join("");
}

// Bảng 3b-1: Tổng hợp lượng hồ sơ theo Chuyên viên được phân công
function renderSpecialistSummaryTable(filtered) {
  const tbody = document.getElementById("specialist-summary-tbody");
  if (!tbody) return;
  const stats = {};
  const keyMap = {
    "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
    "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
    "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
  };
  let assignedTotal = 0;
  let lockedCount = 0;
  filtered.forEach((item) => {
    if (HSMC.isSpecialistEditLocked(item)) lockedCount++;
    else if (HSMC.isAssignedSpecialist(item)) assignedTotal++;
  });
  const eligibleCount = Math.max(0, filtered.length - lockedCount);
  const hideUnassigned = analyticsSpecialistOnlyAssigned && assignedTotal > 0 && !(analyticsSpecialist && HSMC.isNonSpecialistLabel(analyticsSpecialist));
  const totals = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };

  filtered.forEach((item) => {
    const assignedSpec = HSMC.getAssignedSpecialistName(item);
    if (hideUnassigned && !assignedSpec) return;
    const spec = assignedSpec || HSMC.getSpecialistDisplayLabel(item);
    if (!stats[spec]) {
      stats[spec] = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
    }
    stats[spec].total++;
    totals.total++;
    const k = keyMap[item.formulaStatus];
    if (k) {
      stats[spec][k]++;
      totals[k]++;
    }
  });

  const getRate = (st) => {
    const resolved = st.before + st.ontime + st.late;
    return resolved > 0 ? ((st.before + st.ontime) / resolved) * 100 : null;
  };

  let specs = Object.keys(stats).sort((a, b) => {
    const aNon = HSMC.isNonSpecialistLabel(a);
    const bNon = HSMC.isNonSpecialistLabel(b);
    if (aNon && !bNon) return 1;
    if (bNon && !aNon) return -1;
    return stats[b].total - stats[a].total || a.localeCompare(b, "vi");
  });

  const total = totals.total;
  const allFilteredCount = filtered.length;
  if (tableSortState.specialist.key && tableSortState.specialist.dir) {
    const k = tableSortState.specialist.key;
    specs = sortByKey(specs, tableSortState.specialist.dir, (s) => {
      if (k === "specialist") return s;
      if (k === "percent") return total ? stats[s].total / total : 0;
      if (k === "onTimeRate") return getRate(stats[s]);
      return stats[s][k] || 0;
    });
  }

  const realSpecCount = specs.filter((s) => !HSMC.isNonSpecialistLabel(s)).length;
  const countBadge = document.getElementById("specialist-summary-count-badge");
  if (countBadge) countBadge.textContent = `${realSpecCount} chuyên viên`;
  const matchedBadge = document.getElementById("specialist-matched-badge");
  if (matchedBadge) {
    matchedBadge.textContent = assignedTotal > 0
      ? `Đã phân công thực xử lý: ${fmtNum(assignedTotal)}/${fmtNum(eligibleCount)} HS${lockedCount > 0 ? ` (loại ${fmtNum(lockedCount)} HS rút/không TN)` : ""}`
      : `Chưa khớp hồ sơ từ Sheet "Phân công" (0/${fmtNum(eligibleCount)})`;
  }

  if (!specs.length) {
    tbody.innerHTML = `<tr><td colspan="12" class="cell-empty">Không có dữ liệu trong khoảng thời gian hoặc bộ lọc đã chọn.</td></tr>`;
    return;
  }

  const cols = [
    ["overdue", "Hết hạn", "tag-danger"], ["near", "Sắp hết", "tag-warning"], ["processing", "Đang XL", "tag-info"],
    ["before", "HT trước", "tag-success"], ["ontime", "HT đúng", "tag-success"], ["late", "HT trễ", "tag-orange"],
    ["other", "HT khác", "tag-neutral"]
  ];

  const rows = specs.map((spec, idx) => {
    const st = stats[spec];
    const p = total ? (st.total / total) * 100 : 0;
    const rate = getRate(st);
    const rateHtml = rate === null
      ? `<span class="muted">—</span>`
      : `<span class="tag ${rate >= 95 ? "tag-success" : rate >= 80 ? "tag-warning" : "tag-danger"}">${rate.toFixed(1).replace(".", ",")}%</span>`;
    const isNonSpec = HSMC.isNonSpecialistLabel(spec);
    return `<tr class="analytics-card-row">
      <td class="cell-stt">${idx + 1}</td>
      <td class="cell-card-title">
        <span class="card-stt-pill">#${idx + 1}</span>
        <button type="button" class="code" data-filter-specialist-proc="${escapeHtml(spec)}" title="Bấm để lọc bảng Thủ tục theo chuyên viên này" style="text-align: left; font-family: inherit; font-weight: 700; ${isNonSpec ? "color: #64748b;" : ""}">
          ${isNonSpec ? "⚪" : "👤"} ${escapeHtml(spec)}
        </button>
      </td>
      <td class="num cell-card-total" data-label="Tổng"><span class="stat-cell-clickable" ${drillAttrs("all", "", "", spec)} title="Xem danh sách hồ sơ của ${escapeHtml(spec)}">${fmtNum(st.total)}</span></td>
      <td class="cell-card-bar" data-label="Tỷ trọng"><div class="visual-bar-wrap"><div class="visual-bar-track"><div class="visual-bar-fill" style="width:${Math.min(100, Math.max(1, p))}%"></div></div><span class="visual-bar-text">${p.toFixed(1).replace(".", ",")}%</span></div></td>
      ${cols.map(([k, key, cls]) => st[k] > 0
        ? `<td class="center cell-card-stat" data-label="${escapeHtml(key)}"><span class="stat-cell-clickable tag ${cls}" ${drillAttrs(key, "", "", spec)} title="Xem danh sách"><span class="mobile-chip-label">${escapeHtml(key)}: </span>${fmtNum(st[k])}</span></td>`
        : `<td class="center muted cell-card-stat is-zero-cell" data-label="${escapeHtml(key)}">-</td>`).join("")}
      <td class="center cell-card-rate" data-label="Đúng hạn %">${rateHtml}</td>
    </tr>`;
  });

  const grandRate = getRate(totals);
  rows.push(`<tr class="row-total analytics-card-row">
    <td class="cell-stt"></td>
    <td class="cell-card-title">TỔNG CỘNG</td>
    <td class="num total cell-card-total" data-label="Tổng số"><span class="stat-cell-clickable" ${drillAttrs("all", "", "", "")}>${fmtNum(totals.total)}</span></td>
    <td class="cell-card-bar" data-label="Tỷ trọng"><span class="visual-bar-text">100%</span></td>
    ${cols.map(([k, key]) => totals[k] > 0
      ? `<td class="center cell-card-stat" data-label="${escapeHtml(key)}"><span class="stat-cell-clickable" ${drillAttrs(key, "", "", "")}><span class="mobile-chip-label">${escapeHtml(key)}: </span>${fmtNum(totals[k])}</span></td>`
      : `<td class="center muted cell-card-stat is-zero-cell" data-label="${escapeHtml(key)}">-</td>`).join("")}
    <td class="center cell-card-rate" data-label="Đúng hạn %">${grandRate === null ? "—" : grandRate.toFixed(1).replace(".", ",") + "%"}</td>
  </tr>`);
  tbody.innerHTML = rows.join("");
}

// Bảng 3b-2: Lượng hồ sơ theo từng Tên thủ tục hành chính của Chuyên viên được phân công
function renderSpecialistProcTable(filtered) {
  const tbody = document.getElementById("specialist-proc-tbody");
  if (!tbody) return;

  const q = analyticsSpecialistProcSearch.toLowerCase().trim();
  const scopeBadge = document.getElementById("specialist-proc-scope-badge");
  if (scopeBadge) {
    scopeBadge.textContent = analyticsSpecialistProcFilter
      ? `Chuyên viên: ${analyticsSpecialistProcFilter}`
      : (analyticsSpecialist ? `Chuyên viên: ${analyticsSpecialist}` : "Tất cả chuyên viên");
  }

  const keyMap = {
    "Hết hạn": "overdue", "Sắp hết hạn": "near", "Đang xử lý": "processing",
    "Hoàn thành trước hạn": "before", "Hoàn thành đúng hạn": "ontime",
    "Hoàn thành trễ hạn": "late", "Hoàn thành": "other"
  };

  let assignedTotal = 0;
  filtered.forEach((item) => {
    if (HSMC.isAssignedSpecialist(item)) assignedTotal++;
  });
  const hideUnassigned =
    analyticsSpecialistOnlyAssigned &&
    assignedTotal > 0 &&
    !(analyticsSpecialistProcFilter && HSMC.isNonSpecialistLabel(analyticsSpecialistProcFilter)) &&
    !(analyticsSpecialist && HSMC.isNonSpecialistLabel(analyticsSpecialist));

  const pairs = {};
  const totals = { total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };

  filtered.forEach((item) => {
    const assignedSpec = HSMC.getAssignedSpecialistName(item);
    if (hideUnassigned && !assignedSpec) return;
    const spec = assignedSpec || HSMC.getSpecialistDisplayLabel(item);
    if (analyticsSpecialistProcFilter && spec !== analyticsSpecialistProcFilter) return;
    const proc = item.tenThuTuc || "Chưa xác định thủ tục";
    if (q && !spec.toLowerCase().includes(q) && !proc.toLowerCase().includes(q)) return;

    const key = spec + "\u0000" + proc;
    if (!pairs[key]) {
      pairs[key] = { specialist: spec, proc, total: 0, overdue: 0, near: 0, processing: 0, before: 0, ontime: 0, late: 0, other: 0 };
    }
    pairs[key].total++;
    totals.total++;
    const k = keyMap[item.formulaStatus];
    if (k) {
      pairs[key][k]++;
      totals[k]++;
    }
  });

  let rowsList = Object.values(pairs).sort((a, b) => {
    const aNon = HSMC.isNonSpecialistLabel(a.specialist);
    const bNon = HSMC.isNonSpecialistLabel(b.specialist);
    if (aNon && !bNon) return 1;
    if (bNon && !aNon) return -1;
    return a.specialist.localeCompare(b.specialist, "vi") || (b.total - a.total) || a.proc.localeCompare(b.proc, "vi");
  });

  if (tableSortState["specialist-proc"].key && tableSortState["specialist-proc"].dir) {
    const k = tableSortState["specialist-proc"].key;
    rowsList = sortByKey(rowsList, tableSortState["specialist-proc"].dir, (r) =>
      k === "specialist" ? r.specialist : k === "proc" ? r.proc : (r[k] || 0)
    );
  }

  const countBadge = document.getElementById("specialist-proc-count-badge");
  if (countBadge) countBadge.textContent = `${fmtNum(rowsList.length)} nhóm · ${fmtNum(totals.total)} hồ sơ`;

  if (!rowsList.length) {
    tbody.innerHTML = `<tr><td colspan="11" class="cell-empty">Không có dữ liệu thủ tục khớp chuyên viên hoặc từ khóa đã chọn.</td></tr>`;
    return;
  }

  const cols = [
    ["overdue", "Hết hạn", "tag-danger"], ["near", "Sắp hết", "tag-warning"], ["processing", "Đang XL", "tag-info"],
    ["before", "HT trước", "tag-success"], ["ontime", "HT đúng", "tag-success"], ["late", "HT trễ", "tag-orange"],
    ["other", "HT khác", "tag-neutral"]
  ];

  const htmlRows = rowsList.map((r, idx) => {
    const isNonSpec = HSMC.isNonSpecialistLabel(r.specialist);
    const specHtml = !isNonSpec
      ? `<span class="tag tag-primary" style="font-weight: 600;">👤 ${escapeHtml(r.specialist)}</span>`
      : r.specialist === HSMC.UNASSIGNED_LABEL
        ? `<span class="muted">⚪ ${escapeHtml(r.specialist)}</span>`
        : `<span class="tag tag-neutral">⚪ ${escapeHtml(r.specialist)}</span>`;
    return `<tr class="analytics-card-row">
      <td class="cell-stt">${idx + 1}</td>
      <td class="cell-card-spec"><span class="card-stt-pill">#${idx + 1}</span>${specHtml}</td>
      <td class="cell-proc-wide cell-card-title" title="${escapeHtml(r.proc)}"><b>${escapeHtml(r.proc)}</b></td>
      <td class="num cell-card-total" data-label="Tổng"><span class="stat-cell-clickable" ${drillAttrs("all", r.proc, "", r.specialist)} title="Xem danh sách hồ sơ">${fmtNum(r.total)}</span></td>
      ${cols.map(([k, key, cls]) => r[k] > 0
        ? `<td class="center cell-card-stat" data-label="${escapeHtml(key)}"><span class="stat-cell-clickable tag ${cls}" ${drillAttrs(key, r.proc, "", r.specialist)} title="Xem danh sách"><span class="mobile-chip-label">${escapeHtml(key)}: </span>${fmtNum(r[k])}</span></td>`
        : `<td class="center muted cell-card-stat is-zero-cell" data-label="${escapeHtml(key)}">-</td>`).join("")}
    </tr>`;
  });

  htmlRows.push(`<tr class="row-total analytics-card-row">
    <td class="cell-stt"></td>
    <td class="cell-card-title" colspan="2">TỔNG CỘNG</td>
    <td class="num total cell-card-total" data-label="Tổng số"><span class="stat-cell-clickable" ${drillAttrs("all", "", "", analyticsSpecialistProcFilter)}>${fmtNum(totals.total)}</span></td>
    ${cols.map(([k, key]) => totals[k] > 0
      ? `<td class="center cell-card-stat" data-label="${escapeHtml(key)}"><span class="stat-cell-clickable" ${drillAttrs(key, "", "", analyticsSpecialistProcFilter)}><span class="mobile-chip-label">${escapeHtml(key)}: </span>${fmtNum(totals[k])}</span></td>`
      : `<td class="center muted cell-card-stat is-zero-cell" data-label="${escapeHtml(key)}">-</td>`).join("")}
  </tr>`);
  tbody.innerHTML = htmlRows.join("");
}

// Bảng 4: Danh sách chi tiết theo tình trạng
function getStatusDetailFieldFilteredDossiers(base) {
  const q = analyticsStatusDetailSearch.toLowerCase().trim();
  return (base || getFilteredAnalyticsDossiers()).filter((item) => {
    if (analyticsStatusDetailDomain && (item.tenLinhVuc || "Chưa xác định") !== analyticsStatusDetailDomain) return false;
    if (analyticsStatusDetailSpecialist && getSpecialistLabel(item) !== analyticsStatusDetailSpecialist) return false;
    return textMatch(item, q, true);
  });
}

function getStatusDetailFilteredDossiers(base) {
  return getStatusDetailFieldFilteredDossiers(base).filter((item) => {
    if (!matchesStatusProgress(item, analyticsStatusDetailFilter)) return false;
    if (analyticsStatusDetailColL && (((item.trangThaiHoSo || "").trim() || "(Trống)") !== analyticsStatusDetailColL)) return false;
    return true;
  });
}

function updateStatusPillCounts(listForPills) {
  const list = Array.isArray(listForPills) ? listForPills : getStatusDetailFieldFilteredDossiers();
  const counts = { all: list.length };
  document.querySelectorAll(".status-pill-btn[data-status]").forEach((btn) => {
    const key = btn.getAttribute("data-status");
    if (key !== "all") counts[key] = list.filter((i) => matchesStatusProgress(i, key)).length;
    const el = btn.querySelector(".pill-count");
    if (el) el.textContent = fmtNum(counts[key]);
  });
}

function renderStatusDetailColLBar(listForColL) {
  const bar = document.getElementById("status-detail-col-l-bar");
  if (!bar) return;
  const list = Array.isArray(listForColL) ? listForColL : [];
  const counts = {};
  list.forEach((item) => {
    const label = (item.trangThaiHoSo || "").trim() || "(Trống)";
    counts[label] = (counts[label] || 0) + 1;
  });
  const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b, "vi"));
  if (analyticsStatusDetailColL && !(analyticsStatusDetailColL in counts)) {
    counts[analyticsStatusDetailColL] = 0;
    keys.push(analyticsStatusDetailColL);
  }
  const pills = [
    `<span style="font-size: 11.5px; font-weight: 700; color: #475569; margin-right: 4px; white-space: nowrap;">📋 Trạng thái (Cột L):</span>`,
    `<button type="button" class="status-pill-btn ${!analyticsStatusDetailColL ? "active" : ""}" data-col-l-status="" style="padding: 3px 9px; font-size: 11.5px;"><span>Tất cả</span><span class="pill-count">${fmtNum(list.length)}</span></button>`
  ];
  keys.forEach((k) => {
    const isActive = analyticsStatusDetailColL === k;
    pills.push(
      `<button type="button" class="status-pill-btn pill-neutral ${isActive ? "active" : ""}" data-col-l-status="${escapeHtml(k)}" style="padding: 3px 9px; font-size: 11.5px;"><span>${escapeHtml(k)}</span><span class="pill-count">${fmtNum(counts[k])}</span></button>`
    );
  });
  bar.innerHTML = pills.join("");
}

function renderStatusDetailTable(base) {
  const tbody = document.getElementById("status-detail-tbody");
  const fieldFiltered = getStatusDetailFieldFilteredDossiers(base);
  const forPills = analyticsStatusDetailColL
    ? fieldFiltered.filter((i) => ((i.trangThaiHoSo || "").trim() || "(Trống)") === analyticsStatusDetailColL)
    : fieldFiltered;
  updateStatusPillCounts(forPills);

  const forColL = fieldFiltered.filter((i) => matchesStatusProgress(i, analyticsStatusDetailFilter));
  renderStatusDetailColLBar(forColL);

  let filtered = analyticsStatusDetailColL
    ? forColL.filter((i) => ((i.trangThaiHoSo || "").trim() || "(Trống)") === analyticsStatusDetailColL)
    : forColL;
  if (tableSortState["status-detail"].key && tableSortState["status-detail"].dir) {
    filtered = sortByKey(filtered, tableSortState["status-detail"].dir, (item) => getDossierSortValue(item, tableSortState["status-detail"].key));
  }

  document.getElementById("status-detail-total-badge").textContent = `${fmtNum(filtered.length)} hồ sơ`;
  let scope = analyticsStatusDetailFilter !== "all" ? `Tiến độ: ${STATUS_KEY_LABELS[analyticsStatusDetailFilter] || analyticsStatusDetailFilter}` : "Tất cả tiến độ";
  if (analyticsStatusDetailColL) scope += ` • Cột L: ${analyticsStatusDetailColL}`;
  if (analyticsStatusDetailDomain) scope += ` • Lĩnh vực: ${analyticsStatusDetailDomain}`;
  if (analyticsStatusDetailSpecialist) scope += ` • Chuyên viên: ${analyticsStatusDetailSpecialist}`;
  if (analyticsStatusDetailSearch) scope += ` • Lọc: "${analyticsStatusDetailSearch}"`;
  document.getElementById("status-detail-scope-badge").textContent = scope;

  document.querySelectorAll(".status-pill-btn[data-status]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-status") === analyticsStatusDetailFilter));

  const emptyDiv = document.getElementById("status-detail-empty");
  const pag = document.getElementById("status-detail-pagination");
  if (!filtered.length) {
    tbody.innerHTML = "";
    emptyDiv.style.display = "block";
    pag.style.display = "none";
    return;
  }
  emptyDiv.style.display = "none";
  pag.style.display = "flex";

  const totalPages = Math.ceil(filtered.length / STATUS_DETAIL_PAGE_SIZE) || 1;
  analyticsStatusDetailPage = Math.min(Math.max(1, analyticsStatusDetailPage), totalPages);
  const start = (analyticsStatusDetailPage - 1) * STATUS_DETAIL_PAGE_SIZE;

  tbody.innerHTML = filtered.slice(start, start + STATUS_DETAIL_PAGE_SIZE).map((item, idx) => {
    const submitter = (item.nguoiNop || "").trim();
    const owner = (item.chuHoSo || "").trim();
    const ownerSub = owner && submitter && owner !== submitter
      ? `<div class="cell-sub" title="Chủ hồ sơ">Chủ HS: ${escapeHtml(owner)}</div>`
      : "";
    let cardTone = "";
    if (item.formulaStatus === HSMC.PROGRESS.OVERDUE) cardTone = "card-danger";
    else if (item.formulaStatus === HSMC.PROGRESS.NEAR || item.formulaStatus === HSMC.PROGRESS.LATE) cardTone = "card-warning";
    else if (item.formulaStatus === HSMC.PROGRESS.ON_TIME || item.formulaStatus === HSMC.PROGRESS.EARLY) cardTone = "card-success";
    else if (item.formulaStatus === HSMC.PROGRESS.IN_PROGRESS) cardTone = "card-info";
    return `<tr class="dossier-card ${cardTone}">
    <td class="cell-stt">${start + idx + 1}</td>
    <td class="cell-code"><div class="cell-code-row"><span class="card-stt-pill">#${start + idx + 1}</span><button type="button" class="code" data-code="${escapeHtml(item.maHoSo)}">${escapeHtml(item.maHoSo)}</button><a href="${escapeHtml(HSMC.buildDossierSearchUrl(item.maHoSo))}" target="_blank" rel="noopener noreferrer" class="link-portal" title="Mở trực tiếp trên Một Cửa điện tử">🌐</a></div></td>
    <td class="cell-proc" title="${escapeHtml(item.tenThuTuc)}"><b>${escapeHtml(item.tenThuTuc)}</b></td>
    <td class="cell-field" data-label="Lĩnh vực">${escapeHtml(item.tenLinhVuc || "-")}</td>
    <td class="cell-spec" data-label="Chuyên viên">${renderSpecialistBadgeHtml(item, false)}</td>
    <td class="cell-citizen" data-label="Người nộp / SĐT"><div>${escapeHtml(submitter || owner || "-")}</div>${ownerSub}${item.soDienThoai ? `<div class="cell-sub">${escapeHtml(item.soDienThoai)}</div>` : ""}</td>
    <td class="cell-date" data-label="Tiếp nhận">${escapeHtml(item.ngayTiepNhan || "-")}</td>
    <td class="cell-date" data-label="Hạn trả">${escapeHtml(item.ngayHenTra || "-")}</td>
    <td class="center cell-badge-top" data-label="Tiến độ">${getStatusBadge(item.formulaStatus)}</td>
    <td class="center cell-action"><button type="button" class="btn btn-secondary btn-xs btn-view-detail" data-code="${escapeHtml(item.maHoSo)}">Chi tiết</button></td>
  </tr>`;
  }).join("");

  document.getElementById("status-detail-page-indicator").textContent = `Trang ${analyticsStatusDetailPage} / ${totalPages}`;
  document.getElementById("status-detail-btn-prev").disabled = analyticsStatusDetailPage <= 1;
  document.getElementById("status-detail-btn-next").disabled = analyticsStatusDetailPage >= totalPages;
}

function renderCharts(filtered) {
  const container = document.getElementById("analytics-charts");
  if (!container || !window.HSMCCharts) return;
  HSMCCharts.render(container, filtered, {
    parseItemDate,
    onDrill: (status, proc, domain, specialist) => openStatusDetailTab(status || "all", proc || "", domain || "", specialist || "")
  });
}

function switchAnalyticsSubtab(target, base) {
  analyticsActiveSubtab = target;
  const panels = {
    charts: ["subtab-charts-btn", "analytics-panel-charts"],
    domain: ["subtab-domain-summary-btn", "analytics-panel-domain"],
    matrix: ["subtab-matrix-btn", "analytics-panel-matrix"],
    procedure: ["subtab-procedure-detail-btn", "analytics-panel-procedure"],
    specialist: ["subtab-specialist-btn", "analytics-panel-specialist"],
    "status-detail": ["subtab-status-detail-btn", "analytics-panel-status-detail"]
  };
  Object.keys(panels).forEach((k) => {
    const [btnId, panelId] = panels[k];
    const b = document.getElementById(btnId);
    const p = document.getElementById(panelId);
    if (b) b.classList.toggle("active", k === target);
    if (p) p.style.display = k === target ? "block" : "none";
  });
  if (window.HSMCCharts) HSMCCharts.hideTip();

  const filtered = base || getFilteredAnalyticsDossiers();
  if (target === "charts") renderCharts(filtered);
  else if (target === "domain") renderDomainSummaryTable(filtered);
  else if (target === "matrix") renderMatrixTable(filtered);
  else if (target === "procedure") renderProcedureDetailTable(filtered);
  else if (target === "specialist") {
    renderSpecialistSummaryTable(filtered);
    renderSpecialistProcTable(filtered);
  } else if (target === "status-detail") renderStatusDetailTable(filtered);
}

/** Bấm vào số liệu/biểu đồ → mở danh sách chi tiết đúng phạm vi */
function openStatusDetailTab(statusKey, procedureFilter, domainFilter, specialistFilter) {
  const normalize = {
    "Sắp hết hạn": "Sắp hết", "Đang xử lý": "Đang XL", "Hoàn thành trước hạn": "HT trước",
    "Hoàn thành đúng hạn": "HT đúng", "Hoàn thành trễ hạn": "HT trễ", "Hoàn thành": "HT khác"
  };
  analyticsStatusDetailFilter = normalize[statusKey] || statusKey || "all";
  analyticsStatusDetailColL = "";
  analyticsStatusDetailSearch = procedureFilter || "";
  analyticsStatusDetailDomain = domainFilter || "";
  analyticsStatusDetailSpecialist = specialistFilter || "";
  analyticsStatusDetailPage = 1;

  document.getElementById("status-detail-search-input").value = analyticsStatusDetailSearch;
  analyticsActiveSubtab = "status-detail";
  switchTab("analytics");
  document.getElementById("status-detail-filter-domain").value = analyticsStatusDetailDomain;
  const specEl = document.getElementById("status-detail-filter-specialist");
  if (specEl) specEl.value = analyticsStatusDetailSpecialist;

  setTimeout(() => {
    const p = document.getElementById("analytics-panel-status-detail");
    if (p) p.scrollIntoView({ behavior: "smooth", block: "start" });
  }, 80);
}

function buildAnalyticsFilterSummary(now, includeDetailFilters) {
  const dateLabel = analyticsDateFrom || analyticsDateTo
    ? `${analyticsDateFrom ? formatYMDtoVN(analyticsDateFrom) : "…"} – ${analyticsDateTo ? formatYMDtoVN(analyticsDateTo) : "…"}`
    : "Toàn thời gian";
  const parts = [
    `Ngày xuất: ${HSMC.formatDateTimeVN(now.toISOString())}`,
    `Thời gian: ${dateLabel}`,
    `Lĩnh vực: ${analyticsDomain || "Tất cả"}`,
    `Chuyên viên: ${analyticsSpecialist || "Tất cả"}`,
    `Trang tính: ${analyticsSheet || "Tất cả"}`
  ];
  if (includeDetailFilters) {
    if (analyticsStatusDetailFilter && analyticsStatusDetailFilter !== "all") {
      parts.push(`Tiến độ: ${STATUS_KEY_LABELS[analyticsStatusDetailFilter] || analyticsStatusDetailFilter}`);
    }
    if (analyticsStatusDetailColL) parts.push(`Trạng thái (Cột L): ${analyticsStatusDetailColL}`);
    if (analyticsStatusDetailDomain) parts.push(`Lọc Lĩnh vực (DS): ${analyticsStatusDetailDomain}`);
    if (analyticsStatusDetailSpecialist) parts.push(`Lọc Chuyên viên (DS): ${analyticsStatusDetailSpecialist}`);
    if (analyticsStatusDetailSearch) parts.push(`Từ khóa: "${analyticsStatusDetailSearch}"`);
  }
  return parts.join(" · ");
}

function checkMissingSpecialistsBeforeExport(list, proceedFn, opts) {
  const isReturn = !!(opts && opts.isReturn);
  const missing = HSMC.findMissingSpecialistDossiers(list);
  const proceedBtn = document.getElementById("btn-export-proceed-anyway");

  if (missing.total === 0) {
    if (isReturn) {
      const hostDone = document.getElementById("export-missing-content");
      if (hostDone) {
        pendingExportAction = proceedFn;
        pendingExportMissingList = list;
        if (proceedBtn) proceedBtn.textContent = "📥 Xuất Excel ngay";
        hostDone.innerHTML = `
          <div style="background: #ecfdf5; border: 1px solid #a7f3d0; border-left: 4px solid #059669; border-radius: 7px; padding: 14px 16px; font-size: 13px; line-height: 1.6; color: #065f46;">
            <div style="font-weight: 700; font-size: 14px;">🎉 Tuyệt vời! Tất cả hồ sơ đã được phân công chuyên viên đầy đủ.</div>
            <div style="margin-top: 4px;">Bấm <b>📥 Xuất Excel ngay</b> bên dưới để hoàn tất xuất báo cáo.</div>
          </div>
        `;
        openModal("export-missing-specialist-modal");
        return;
      }
    }
    pendingExportAction = null;
    pendingExportMissingList = null;
    returnToExportMissingAfterDetail = false;
    proceedFn();
    return;
  }

  const host = document.getElementById("export-missing-content");
  if (!host) {
    proceedFn();
    return;
  }

  pendingExportAction = proceedFn;
  pendingExportMissingList = list;
  if (proceedBtn) proceedBtn.textContent = "📥 Vẫn tiếp tục xuất Excel";
  const completedCount = missing.completedMissing.length;
  const activeCount = missing.activeMissing.length;

  const summaryParts = [];
  if (completedCount > 0) {
    summaryParts.push(`<div style="color: #b91c1c; font-weight: 700;">🔴 ${fmtNum(completedCount)} hồ sơ đã có kết quả / đã hoàn thành nhưng CHƯA phân công chuyên viên (nên điền ngay để bảng Chuyên viên khớp 100%).</div>`);
  }
  if (activeCount > 0) {
    summaryParts.push(`<div style="color: #92400e; font-weight: 600;">🟡 ${fmtNum(activeCount)} hồ sơ đang xử lý / mới tiếp nhận chưa phân công chuyên viên.</div>`);
  }

  const maxShow = 40;
  const shown = missing.allMissing.slice(0, maxShow);
  const rowsHtml = shown.map((item, idx) => {
    const isCompletedItem = (item.formulaStatus || "").startsWith("Hoàn thành") || HSMC.isMeaningfulCell(item.ngayKetThuc);
    return `<tr class="missing-spec-card ${isCompletedItem ? "is-urgent" : ""}">
      <td class="cell-stt">${idx + 1}</td>
      <td class="ms-code"><span class="card-stt-pill">#${idx + 1}</span><span class="ms-code-text">${escapeHtml(item.maHoSo || "")}</span></td>
      <td class="ms-status" data-label="Trạng thái">${getStatusBadge(item.trangThaiHoSo)}${isCompletedItem ? ' <span class="tag tag-danger" style="font-size: 10px;">Cần điền</span>' : ""}</td>
      <td class="cell-date ms-date" data-label="Tiếp nhận">${escapeHtml(item.ngayTiepNhan || "---")}</td>
      <td class="ms-proc" data-label="Tên thủ tục" title="${escapeHtml(item.tenThuTuc || "")}">${escapeHtml(item.tenThuTuc || "---")}</td>
      <td class="center ms-action"><button type="button" class="btn btn-primary btn-xs btn-fill-missing-spec" data-code="${escapeHtml(item.maHoSo || "")}">✏️ Điền CV</button></td>
    </tr>`;
  }).join("");

  const overflowHtml = missing.total > maxShow
    ? `<div class="muted" style="font-size: 11.5px; margin-top: 6px;">… và còn ${fmtNum(missing.total - maxShow)} hồ sơ chưa phân công khác.</div>`
    : "";

  host.innerHTML = `
    <div style="background: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #d97706; border-radius: 7px; padding: 10px 12px; margin-bottom: 10px; font-size: 12.5px; line-height: 1.55;">
      ${summaryParts.join("")}
      <div style="color: #475569; margin-top: 4px; font-size: 12px;">Bấm <b>✏️ Điền CV</b> ở từng dòng để mở trực tiếp ô cập nhật chuyên viên lên Google Sheet, hoặc bấm <b>📥 Vẫn tiếp tục xuất Excel</b> nếu muốn xuất ngay.</div>
    </div>
    <div class="table-container missing-spec-wrap" style="max-height: 320px; overflow-y: auto;">
      <table class="missing-spec-table">
        <thead>
          <tr>
            <th style="width: 40px;">STT</th>
            <th style="width: 155px;">Mã hồ sơ</th>
            <th style="width: 150px;">Trạng thái (Cột L)</th>
            <th style="width: 115px;">Tiếp nhận</th>
            <th>Tên thủ tục</th>
            <th class="center" style="width: 96px;">Thao tác</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    ${overflowHtml}
  `;

  openModal("export-missing-specialist-modal");
}

function runExportAnalyticsExcelNow() {
  const fullList = Array.isArray(allDossiers) ? allDossiers.slice() : [];
  if (!fullList.length) {
    showToast("Chưa có dữ liệu hồ sơ để xuất báo cáo toàn bộ.", "warning");
    return;
  }
  const now = new Date();
  let detailList = fullList.slice();
  if (tableSortState["status-detail"].key && tableSortState["status-detail"].dir) {
    detailList = sortByKey(detailList, tableSortState["status-detail"].dir, (item) => getDossierSortValue(item, tableSortState["status-detail"].key));
  }

  const fullSummary = `Ngày xuất: ${HSMC.formatDateTimeVN(now.toISOString())} · Phạm vi: Toàn bộ dữ liệu (không áp dụng bộ lọc)`;

  try {
    const sheets = HSMC.buildAnalyticsExcelSheets({
      filtered: fullList,
      detailList,
      now,
      filterSummary: fullSummary,
      detailFilterSummary: fullSummary,
      onlyAssigned: false,
      selectedSpecialist: "",
      specialistProcFilter: "",
      specialistProcSearch: "",
      holidaySet: cachedHolidaySet
    });
    const stamp = formatDateToYMD(now);
    const res = HSMC.downloadXlsx(`Bao_Cao_Toan_Bo_Ho_So_${stamp}.xlsx`, sheets);
    showToast(`📊 Đã xuất toàn bộ "${res.filename}" (${res.sheetCount} sheet, ${fmtNum(fullList.length)} hồ sơ)!`, "success");
  } catch (err) {
    showToast("❌ Lỗi xuất Excel: " + (err && err.message ? err.message : err), "error");
  }
}

function exportAnalyticsExcel() {
  const fullList = Array.isArray(allDossiers) ? allDossiers : [];
  if (!fullList.length) {
    showToast("Chưa có dữ liệu hồ sơ để xuất báo cáo toàn bộ.", "warning");
    return;
  }
  checkMissingSpecialistsBeforeExport(fullList, runExportAnalyticsExcelNow);
}

function runExportStatusDetailExcelNow() {
  let list = getStatusDetailFilteredDossiers();
  if (!list.length) {
    showToast("Không có hồ sơ nào khớp bộ lọc hiện tại để xuất Excel.", "warning");
    return;
  }
  if (tableSortState["status-detail"].key && tableSortState["status-detail"].dir) {
    list = sortByKey(list, tableSortState["status-detail"].dir, (item) => getDossierSortValue(item, tableSortState["status-detail"].key));
  }
  const now = new Date();
  const filterSummary = buildAnalyticsFilterSummary(now, true);
  try {
    const sheets = HSMC.buildStatusDetailExcelSheets({
      list,
      now,
      filterSummary,
      holidaySet: cachedHolidaySet
    });
    const stamp = formatDateToYMD(now);
    const res = HSMC.downloadXlsx(`Danh_Sach_Theo_Bo_Loc_${stamp}.xlsx`, sheets);
    showToast(`📥 Đã xuất theo bộ lọc "${res.filename}" (${fmtNum(list.length)} hồ sơ + tổng hợp trạng thái)!`, "success");
  } catch (err) {
    showToast("❌ Lỗi xuất Excel: " + (err && err.message ? err.message : err), "error");
  }
}

function exportStatusDetailExcel() {
  const list = getStatusDetailFilteredDossiers();
  if (!list.length) {
    showToast("Không có hồ sơ nào khớp bộ lọc hiện tại để xuất Excel.", "warning");
    return;
  }
  checkMissingSpecialistsBeforeExport(list, runExportStatusDetailExcelNow);
}

// ----------------------------------------------------
// TAB 4: CÀI ĐẶT
// ----------------------------------------------------
function setWarnPercentSelect(id, value) {
  const sel = document.getElementById(id);
  if (!sel) return;
  const v = String(value);
  if (!Array.from(sel.options).some((o) => o.value === v)) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = `≤ ${v.replace(".", ",")}% thời gian`;
    sel.appendChild(o);
  }
  sel.value = v;
}

function updateWarnRuleUnitHint() {
  const el = document.getElementById("settings-warn-rule-unit");
  const method = document.getElementById("settings-calc-method");
  if (!el || !method) return;
  if (method.value === "working_days") {
    el.innerHTML = `Tỷ lệ thời gian còn lại được tính theo <b>ngày làm việc</b> (trừ T7, CN, ngày lễ). Hồ sơ có hạn hôm nay hoặc đã qua hạn (<code>≤ 0</code> ngày) luôn được báo <b>Hết hạn</b>.`;
  } else {
    el.innerHTML = `Tỷ lệ thời gian còn lại được tính theo <b>ngày tự nhiên</b> (<code>(INT(G) - TODAY()) / (INT(G) - INT(F))</code>, khớp công thức Sheet). Hồ sơ có hạn hôm nay hoặc đã qua hạn (<code>≤ 0</code> ngày) luôn được báo <b>Hết hạn</b>.`;
  }
}

function renderOnlineHolidaysBox(list, source) {
  const box = document.getElementById("settings-online-holidays-box");
  const countSpan = document.getElementById("settings-online-holidays-count");
  const tagsContainer = document.getElementById("settings-online-holidays-tags");
  const statusSpan = document.getElementById("settings-online-holidays-status");
  if (!box || !countSpan || !tagsContainer) return;

  if (!Array.isArray(list) || list.length === 0) {
    box.style.display = "none";
    countSpan.textContent = "0";
    tagsContainer.innerHTML = "";
    return;
  }

  box.style.display = "block";
  countSpan.textContent = String(list.length);
  if (statusSpan) {
    const srcName = source === "nager" ? "Nager.Date API" : "Google Calendar VN";
    statusSpan.textContent = "Nguồn: " + srcName;
  }

  tagsContainer.innerHTML = list.map((item) => {
    const dStr = escapeHtml(item.date || "");
    const nameStr = escapeHtml(item.name || "Ngày lễ");
    return `<span style="display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; background: #e0f2fe; color: #0369a1; border: 1px solid #bae6fd; border-radius: 4px; font-size: 11px; font-weight: 500;" title="${nameStr}">` +
      `📅 <b>${dStr}</b>: ${nameStr}` +
      `</span>`;
  }).join("");
}

async function handleFetchOnlineHolidays(showNotification = true) {
  const btn = document.getElementById("settings-btn-fetch-online-holidays");
  const originalText = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = "⏳ Đang tải...";
  }

  try {
    const fetchFunc = async (u) => {
      try {
        const text = await webFetchText(u);
        if (text) return text;
      } catch (e) {}
      const res = await fetch(u, { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.text();
    };

    const currentYear = new Date().getFullYear();
    const result = await HSMC.fetchOnlineHolidays(currentYear, fetchFunc);
    if (result && Array.isArray(result.holidays) && result.holidays.length > 0) {
      autoHolidays = result.holidays;
      autoHolidaysSource = result.source || "google";
      await storageSet({ autoHolidays: autoHolidays, autoHolidaysSource: autoHolidaysSource });
      renderOnlineHolidaysBox(autoHolidays, autoHolidaysSource);
      if (showNotification) {
        const srcLabel = autoHolidaysSource === "nager" ? "Nager.Date API" : "Google Calendar VN";
        showToast(`✅ Đã tải thành công ${autoHolidays.length} ngày lễ từ ${srcLabel}.`, "success");
      }
      return autoHolidays;
    } else {
      throw new Error("Không lấy được dữ liệu ngày lễ hợp lệ từ API.");
    }
  } catch (err) {
    if (showNotification) {
      showToast("❌ Không thể tải ngày lễ trực tuyến: " + (err.message || err), "error");
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalText;
    }
  }
}

function loadSettingsIntoForm() {
  Storage.get([
    "sheetUrl", "lastSheetUrl", "warnPercentMid", "warnPercentLong", "ruleVersion", "calcMethod",
    "checkInterval", "availableFields", "selectedFields", "availableStatuses", "selectedStatuses", "extraHolidays",
    "autoHolidays", "autoHolidaysSource", "availableSheets", "selectedSheets", "customSheets",
    "columnMapping", "enableStepTracking", "stepDefinitions", "sheetHeaders",
    "assignmentSheetName", "assignmentCodeCol", "assignmentAssigneeCol", "assignmentMeta",
    "googleOAuthClientId", "autoSyncMissingCodes", "noResultSheetName", "noResultMeta",
    "allScannedSheets", "hiddenSheets"
  ], (data) => {
    let url = data.sheetUrl || data.lastSheetUrl || "";
    if (!url) {
      try { url = localStorage.getItem("hoSoMotCua_savedSheetUrl") || ""; } catch (e) {}
    }
    const rule = HSMC.resolveRuleConfig(data);
    document.getElementById("settings-sheet-url").value = url || "";
    setWarnPercentSelect("settings-warn-percent-mid", rule.warnPercentMid);
    setWarnPercentSelect("settings-warn-percent-long", rule.warnPercentLong);
    document.getElementById("settings-calc-method").value = rule.calcMethod;
    updateWarnRuleUnitHint();
    document.getElementById("settings-check-interval").value = String(data.checkInterval ?? HSMC.DEFAULTS.checkInterval);
    document.getElementById("settings-extra-holidays").value =
      data.extraHolidays === undefined ? HSMC.DEFAULT_EXTRA_HOLIDAYS : data.extraHolidays;

    autoHolidays = Array.isArray(data.autoHolidays) ? data.autoHolidays : [];
    autoHolidaysSource = data.autoHolidaysSource || "";
    renderOnlineHolidaysBox(autoHolidays, autoHolidaysSource);
    if (!autoHolidays || autoHolidays.length === 0) {
      handleFetchOnlineHolidays(false).catch(() => {});
    }

    columnMapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING, data.columnMapping || {});
    enableStepTracking = !!data.enableStepTracking;
    detectedSheetHeaders = data.sheetHeaders || [];
    stepDefinitions = Array.isArray(data.stepDefinitions) && data.stepDefinitions.length > 0
      ? data.stepDefinitions
      : HSMC.detectWorkflowSteps(detectedSheetHeaders, columnMapping);

    renderColumnMappingForm(columnMapping, detectedSheetHeaders);
    renderStepTrackingForm(enableStepTracking, stepDefinitions, detectedSheetHeaders);

    const availableFields = (data.availableFields && data.availableFields.length) ? data.availableFields : uniqueSorted(allDossiers, "tenLinhVuc");
    const availableStatuses = (data.availableStatuses && data.availableStatuses.length) ? data.availableStatuses : uniqueSorted(allDossiers, "trangThaiHoSo");
    const defaultSelFields = Array.isArray(HSMC.DEFAULT_SELECTED_FIELDS) ? HSMC.DEFAULT_SELECTED_FIELDS : availableFields;
    const defaultSelStatuses = Array.isArray(HSMC.DEFAULT_ACTIVE_STATUSES) && HSMC.DEFAULT_ACTIVE_STATUSES.length
      ? HSMC.DEFAULT_ACTIVE_STATUSES
      : availableStatuses.filter((s) => HSMC.isMonitoredStatusByDefault(s));
    renderCheckboxList("settings-fields-container", availableFields, (data.selectedFields && data.selectedFields.length) ? data.selectedFields : defaultSelFields, "field");
    renderCheckboxList("settings-statuses-container", availableStatuses, (data.selectedStatuses && data.selectedStatuses.length) ? data.selectedStatuses : defaultSelStatuses, "status");

    // Danh sách Sheet theo dõi
    const availSheets = (data.availableSheets && data.availableSheets.length) ? data.availableSheets : [HSMC.SHEET_NAME];
    const selSheets = (data.selectedSheets && data.selectedSheets.length) ? data.selectedSheets : [HSMC.SHEET_NAME];
    const savedAssignName = data.assignmentSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : String(data.assignmentSheetName || "").trim();
    const savedNrName = data.noResultSheetName === undefined ? HSMC.NO_RESULT_SHEET_NAME : String(data.noResultSheetName || "").trim();
    renderSheetsChecklist(availSheets, selSheets, {
      hiddenSheets: data.hiddenSheets || [],
      allScannedSheets: data.allScannedSheets || [],
      assignSheetName: savedAssignName,
      noResultSheetName: savedNrName,
      assignFound: !!(data.assignmentMeta && data.assignmentMeta.found),
      noResultFound: !!(data.noResultMeta && data.noResultMeta.found)
    });
    const customSheetsEl = document.getElementById("settings-custom-sheets");
    if (customSheetsEl && data.customSheets) customSheetsEl.value = data.customSheets;

    // Cấu hình Sheet Phân công Chuyên viên
    const assignSheetEl = document.getElementById("settings-assign-sheet");
    const assignCodeEl = document.getElementById("settings-assign-code-col");
    const assignPersonEl = document.getElementById("settings-assign-person-col");
    if (assignSheetEl) {
      assignSheetEl.value = data.assignmentSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : data.assignmentSheetName;
    }
    if (assignCodeEl) assignCodeEl.value = data.assignmentCodeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol;
    if (assignPersonEl) assignPersonEl.value = data.assignmentAssigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol;
    const autoSyncEl = document.getElementById("settings-auto-sync-missing-codes");
    if (autoSyncEl) autoSyncEl.checked = data.autoSyncMissingCodes !== false;
    updateAssignmentStatusBadge(data.assignmentMeta || lastAssignmentMeta);

    const nrSheetEl = document.getElementById("settings-no-result-sheet");
    if (nrSheetEl) {
      nrSheetEl.value = data.noResultSheetName === undefined ? HSMC.NO_RESULT_SHEET_NAME : data.noResultSheetName;
    }
    updateNoResultStatusBadge(data.noResultMeta || noResultMeta);

    googleOAuthClientId = data.googleOAuthClientId || "";
    const clientIdEl = document.getElementById("settings-google-client-id");
    if (clientIdEl) clientIdEl.value = googleOAuthClientId;
    refreshWebGoogleOAuthStatus();
  });
}

// ----------------------------------------------------
// GOOGLE OAUTH 2.0 (WEB POPUP) & SHEETS API v4
// ----------------------------------------------------
function getWebOAuthRedirectUri() {
  return window.location.origin + window.location.pathname;
}

function readWebOAuthSession() {
  try {
    const raw = localStorage.getItem(WEB_OAUTH_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function writeWebOAuthSession(sess) {
  try {
    if (!sess) localStorage.removeItem(WEB_OAUTH_SESSION_KEY);
    else localStorage.setItem(WEB_OAUTH_SESSION_KEY, JSON.stringify(sess));
  } catch (e) {}
}

function setSettingsOAuthMsg(text, type) {
  const el = document.getElementById("settings-oauth-msg");
  if (!el) return;
  el.textContent = text || "";
  el.className = "specialist-editor-msg" + (type ? " msg-" + type : "");
}

function setModalSpecialistMsg(text, type) {
  const el = document.getElementById("modal-specialist-msg");
  if (!el) return;
  el.textContent = text || "";
  el.className = "specialist-editor-msg" + (type ? " msg-" + type : "");
}

function refreshWebGoogleOAuthStatus() {
  const s = readWebOAuthSession();
  const hasToken = !!(s && s.accessToken);
  const expired = hasToken ? (Number(s.expiresAt || 0) <= Date.now() + 30000) : true;
  googleOAuthStatus = {
    signedIn: hasToken,
    expired,
    email: (s && s.email) || "",
    name: (s && s.name) || "",
    expiresAt: (s && s.expiresAt) || 0,
    redirectUri: getWebOAuthRedirectUri()
  };

  const badge = document.getElementById("settings-oauth-status-badge");
  const signinBtn = document.getElementById("settings-btn-google-signin");
  const logoutBtn = document.getElementById("settings-btn-google-logout");
  const redirectEl = document.getElementById("settings-oauth-redirect-uri");
  const isReady = hasToken && !expired;

  if (badge) {
    if (isReady) {
      badge.className = "badge-pill";
      badge.style.background = "#dcfce7";
      badge.style.color = "#15803d";
      badge.style.border = "1px solid #bbf7d0";
      badge.textContent = `🟢 Đã kết nối: ${googleOAuthStatus.email || "Tài khoản Google"}`;
    } else if (hasToken && expired) {
      badge.className = "badge-pill badge-warning";
      badge.style.background = "";
      badge.style.color = "";
      badge.style.border = "";
      badge.textContent = `🟡 Phiên hết hạn (${googleOAuthStatus.email || "cần đăng nhập lại"})`;
    } else {
      badge.className = "badge-pill badge-total";
      badge.style.background = "";
      badge.style.color = "";
      badge.style.border = "";
      badge.textContent = "⚪ Chưa đăng nhập Google";
    }
  }
  if (signinBtn) signinBtn.textContent = isReady ? "🔄 Đổi tài khoản Google" : "🔐 Đăng nhập Google";
  if (logoutBtn) logoutBtn.style.display = hasToken ? "inline-flex" : "none";
  if (redirectEl) redirectEl.textContent = googleOAuthStatus.redirectUri;
  renderModalOAuthStrip();
  return googleOAuthStatus;
}

function renderModalOAuthStrip() {
  const strip = document.getElementById("modal-specialist-oauth-strip");
  if (!strip) return;
  const st = googleOAuthStatus || {};
  const isReady = !!(st.signedIn && !st.expired);
  if (!googleOAuthClientId) {
    strip.innerHTML = `
      <span>⚠️ <b>Chưa cấu hình Google OAuth Client ID</b> để ghi lên Google Sheet.</span>
      <button type="button" id="modal-btn-goto-oauth-settings" class="btn btn-primary btn-xs">⚙️ Cài đặt Google OAuth</button>
    `;
    return;
  }
  if (isReady) {
    strip.innerHTML = `
      <span>🟢 Google: <b>${escapeHtml(st.email || "Đã đăng nhập")}</b></span>
      <button type="button" id="modal-btn-oauth-signin" class="btn btn-secondary btn-xs">🔄 Đổi tài khoản</button>
    `;
    return;
  }
  strip.innerHTML = `
    <span>${st.signedIn && st.expired ? `🟡 Phiên Google (${escapeHtml(st.email || "")}) đã hết hạn.` : "🔒 Chưa đăng nhập tài khoản Google."}</span>
    <button type="button" id="modal-btn-oauth-signin" class="btn btn-primary btn-xs">🔐 Đăng nhập Google</button>
  `;
}

function randomWebOAuthState() {
  const arr = new Uint8Array(24);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function startWebGoogleOAuthSignIn(sourceContext) {
  const cidInput = document.getElementById("settings-google-client-id");
  const cid = (sourceContext === "settings" && cidInput ? cidInput.value.trim() : "") || googleOAuthClientId.trim();
  if (!cid) {
    const msg = "Chưa nhập Google OAuth Client ID. Vui lòng nhập Client ID trong tab Cài đặt.";
    if (sourceContext === "modal") setModalSpecialistMsg("⚠️ " + msg, "error");
    else setSettingsOAuthMsg("❌ " + msg, "error");
    showToast(msg, "warning");
    return;
  }
  googleOAuthClientId = cid;
  await storageSet({ googleOAuthClientId: cid });

  const state = randomWebOAuthState();
  webOAuthPendingState = state;
  webOAuthPendingSource = sourceContext || "settings";

  const params = new URLSearchParams({
    client_id: cid,
    redirect_uri: getWebOAuthRedirectUri(),
    response_type: "token",
    scope: HSMC.GOOGLE_OAUTH_SCOPES,
    state,
    prompt: "select_account",
    include_granted_scopes: "true"
  });
  const url = "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString();
  const popup = window.open(url, "hsmc_google_oauth", "width=520,height=640,menubar=no,toolbar=no,status=no");
  if (!popup) {
    const msg = "Trình duyệt đã chặn cửa sổ bật lên (popup). Hãy cho phép popup cho trang này rồi bấm Đăng nhập Google lại.";
    if (sourceContext === "modal") setModalSpecialistMsg("❌ " + msg, "error");
    else setSettingsOAuthMsg("❌ " + msg, "error");
    showToast(msg, "error");
    return;
  }
  const waitMsg = "🌐 Đã mở cửa sổ đăng nhập Google. Vui lòng chọn tài khoản có quyền chỉnh sửa Sheet...";
  if (sourceContext === "modal") setModalSpecialistMsg(waitMsg, "info");
  else setSettingsOAuthMsg(waitMsg, "info");
}

window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin || !e.data || e.data.type !== "HSMC_GOOGLE_OAUTH_CALLBACK") return;
  const src = webOAuthPendingSource || "settings";
  const expectedState = webOAuthPendingState;
  webOAuthPendingState = "";

  const report = (msg, type) => {
    if (src === "modal") setModalSpecialistMsg(msg, type);
    else setSettingsOAuthMsg(msg, type);
    showToast(msg.replace(/^[✅❌ℹ️⚠️]\s*/, ""), type === "error" ? "error" : "success");
  };

  if (e.data.error) {
    report("❌ Google từ chối đăng nhập: " + e.data.error, "error");
    return;
  }
  if (!expectedState || e.data.state !== expectedState || !e.data.access_token) {
    report("❌ Xác thực Google không hợp lệ hoặc bị hủy.", "error");
    return;
  }

  let email = "";
  let name = "";
  try {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: "Bearer " + e.data.access_token }
    });
    if (r.ok) {
      const info = await r.json();
      email = (info && info.email) || "";
      name = (info && info.name) || "";
    }
  } catch (err) {}

  writeWebOAuthSession({
    accessToken: e.data.access_token,
    expiresAt: Date.now() + Math.max(60, Number(e.data.expires_in) || 3600) * 1000,
    email,
    name
  });
  refreshWebGoogleOAuthStatus();
  report(`✅ Đã đăng nhập Google: ${email || "Thành công"}!`, "success");
});

function logoutWebGoogleOAuth() {
  const s = readWebOAuthSession();
  if (s && s.accessToken) {
    fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(s.accessToken), { method: "POST" }).catch(() => {});
  }
  writeWebOAuthSession(null);
  refreshWebGoogleOAuthStatus();
  setSettingsOAuthMsg("ℹ️ Đã đăng xuất tài khoản Google.", "info");
  showToast("Đã đăng xuất tài khoản Google.", "info");
}

async function callWebGoogleSheetsApi(req) {
  const s = readWebOAuthSession();
  if (!s || !s.accessToken) {
    return { ok: false, status: 401, data: { error: { status: "NOT_SIGNED_IN", message: "NOT_SIGNED_IN" } }, email: "" };
  }
  if (Number(s.expiresAt || 0) <= Date.now() + 5000) {
    return { ok: false, status: 401, data: { error: { status: "TOKEN_EXPIRED", message: "TOKEN_EXPIRED" } }, email: s.email || "" };
  }
  const method = String(req.method || "GET").toUpperCase();
  const opts = {
    method,
    cache: "no-store",
    headers: { Authorization: "Bearer " + s.accessToken }
  };
  if (method !== "GET" && req.body !== undefined && req.body !== null) {
    opts.headers["Content-Type"] = "application/json; charset=utf-8";
    opts.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  }
  const res = await fetch("https://sheets.googleapis.com" + req.path, opts);
  const text = await res.text();
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : {}; } catch (e) {}
  return { ok: res.ok, status: res.status, data: parsed, email: s.email || "" };
}

function collectRealSpecialists() {
  const set = new Set();
  (allDossiers || []).forEach((d) => {
    const s = HSMC.getAssignedSpecialistName(d);
    if (s) set.add(s);
  });
  return Array.from(set).sort((a, b) => a.localeCompare(b, "vi"));
}

function syncModalSpecialistEditorControls() {
  const inp = document.getElementById("modal-specialist-input");
  const saveBtn = document.getElementById("modal-btn-save-specialist");
  if (!inp) return;
  const val = inp.value.trim();
  const normVal = val ? HSMC.normalizeSpecialistName(val) : "";
  document.querySelectorAll("#modal-specialist-chips .specialist-chip").forEach((chip) => {
    chip.classList.toggle("active", !!normVal && chip.dataset.specialist === normVal);
  });
  if (saveBtn && !modalSpecialistSaving) {
    if (normVal) {
      saveBtn.textContent = "💾 Lưu lên Google Sheet";
    } else {
      const curItem = (currentModalIsNoResult && noResultDossiers.find((d) => d.maHoSo === currentModalDossierCode)) ||
        allDossiers.find((d) => d.maHoSo === currentModalDossierCode) ||
        currentAlerts.find((d) => d.maHoSo === currentModalDossierCode) ||
        noResultDossiers.find((d) => d.maHoSo === currentModalDossierCode);
      const hasExisting = curItem && HSMC.isAssignedSpecialist(curItem);
      saveBtn.textContent = hasExisting ? "💾 Xóa trắng trên Sheet" : "💾 Lưu chuyên viên";
    }
  }
}

async function applyLocalSpecialistUpdate(maHoSo, cleanedSpecialist, sheetRes) {
  const targetNorm = HSMC.normalizeDossierCode(maHoSo);
  (allDossiers || []).forEach((d) => {
    if (d && HSMC.normalizeDossierCode(d.maHoSo) === targetNorm) d.chuyenVien = cleanedSpecialist;
  });
  (currentAlerts || []).forEach((d) => {
    if (d && HSMC.normalizeDossierCode(d.maHoSo) === targetNorm) d.chuyenVien = cleanedSpecialist;
  });
  let nrUpdated = false;
  (noResultDossiers || []).forEach((d) => {
    if (d && HSMC.normalizeDossierCode(d.maHoSo) === targetNorm) {
      d.chuyenVien = cleanedSpecialist;
      nrUpdated = true;
    }
  });

  const realSpecs = collectRealSpecialists();
  const matchedDossiers = (allDossiers || []).filter((d) => HSMC.isAssignedSpecialist(d)).length;
  lastAssignmentMeta = Object.assign({}, lastAssignmentMeta || {}, {
    sheetName: (sheetRes && sheetRes.sheetTitle) || assignSheetNameConfig || HSMC.ASSIGNMENT_SHEET_NAME,
    found: true,
    matchedDossiers,
    specialistCount: realSpecs.length,
    detectedCols: {
      codeCol: (sheetRes && sheetRes.codeCol) || assignCodeColConfig || "B",
      assigneeCol: (sheetRes && sheetRes.assigneeCol) || assignAssigneeColConfig || "C"
    }
  });

  const writePayload = { allDossiers, currentAlerts, assignmentMeta: lastAssignmentMeta };
  if (nrUpdated) {
    writePayload.noResultDossiers = noResultDossiers;
    if (noResultMeta) {
      noResultMeta = Object.assign({}, noResultMeta, {
        matchedSpecialists: noResultDossiers.filter((d) => HSMC.isAssignedSpecialist(d)).length
      });
      writePayload.noResultMeta = noResultMeta;
    }
  }
  await storageSet(writePayload);
  updateAssignmentStatusBadge(lastAssignmentMeta);
  populateLookupDropdowns();
  renderAlertsTable();
  renderNoResultTable();
  if (document.getElementById("view-lookup").style.display !== "none") renderLookupTable();
  if (document.getElementById("view-analytics").style.display !== "none") renderAnalytics();
}

async function handleSaveModalSpecialist() {
  if (modalSpecialistSaving || !currentModalDossierCode) return;
  const item = (currentModalIsNoResult && noResultDossiers.find((d) => d.maHoSo === currentModalDossierCode)) ||
    allDossiers.find((d) => d.maHoSo === currentModalDossierCode) ||
    currentAlerts.find((d) => d.maHoSo === currentModalDossierCode) ||
    noResultDossiers.find((d) => d.maHoSo === currentModalDossierCode);
  if (!item) return;

  if (HSMC.isSpecialistEditLocked(item)) {
    setModalSpecialistMsg(`🔒 Đã khóa phân công đối với hồ sơ "${HSMC.getSpecialistEditLockReason(item)}".`, "error");
    return;
  }
  if (!HSMC.isValidSheetUrl(sheetUrl)) {
    setModalSpecialistMsg("❌ Chưa có liên kết Google Sheet hợp lệ trong tab Cài đặt.", "error");
    return;
  }
  if (!googleOAuthClientId) {
    setModalSpecialistMsg("⚠️ Chưa nhập Google OAuth Client ID. Bấm '⚙️ Cài đặt Google OAuth' ở trên.", "error");
    return;
  }
  const st = refreshWebGoogleOAuthStatus();
  if (!st.signedIn || st.expired) {
    setModalSpecialistMsg("🔒 Vui lòng bấm '🔐 Đăng nhập Google' ở khung trên trước khi lưu lên Google Sheet.", "error");
    return;
  }

  const inp = document.getElementById("modal-specialist-input");
  const saveBtn = document.getElementById("modal-btn-save-specialist");
  const clearBtn = document.getElementById("modal-btn-clear-specialist");
  const rawVal = inp ? inp.value : "";

  modalSpecialistSaving = true;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "⏳ Đang lưu lên Sheet..."; }
  if (clearBtn) clearBtn.disabled = true;
  setModalSpecialistMsg("⏳ Đang đối chiếu mã hồ sơ và cập nhật Google Sheets API v4...", "info");

  try {
    const res = await HSMC.updateAssignmentInGoogleSheet({
      item,
      maHoSo: item.maHoSo,
      sheetUrl,
      assignSheetName: assignSheetNameConfig,
      codeCol: assignCodeColConfig,
      assigneeCol: assignAssigneeColConfig,
      newSpecialist: rawVal
    }, callWebGoogleSheetsApi);

    await applyLocalSpecialistUpdate(item.maHoSo, res.specialist, res);

    const badgeHost = document.getElementById("modal-specialist-badge-host");
    if (badgeHost) badgeHost.innerHTML = renderSpecialistBadgeHtml(item, true);

    const chipsHost = document.getElementById("modal-specialist-chips");
    if (chipsHost) {
      const specs = collectRealSpecialists();
      chipsHost.innerHTML = specs.length
        ? specs.map((s) => `<button type="button" class="specialist-chip ${s === res.specialist ? "active" : ""}" data-specialist="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join("")
        : `<span class="muted" style="font-size: 11.5px;">Chưa có chuyên viên nào trong Sheet "Phân công".</span>`;
    }
    if (inp) inp.value = res.specialist || "";

    let successMsg = "";
    if (res.action === "appended") {
      successMsg = `✅ Đã thêm dòng ${res.rowNumber} (Cột ${res.codeCol}–${res.assigneeCol}) trên Sheet "${res.sheetTitle}": ${res.specialist}`;
    } else if (res.action === "cleared") {
      successMsg = `✅ Đã xóa trắng Cột ${res.assigneeCol} (dòng ${res.rowNumber}) trên Sheet "${res.sheetTitle}".`;
    } else if (res.action === "noop") {
      successMsg = `ℹ️ Hồ sơ này chưa có trong Sheet "${res.sheetTitle}" nên giữ trạng thái chưa phân công.`;
    } else {
      successMsg = `✅ Đã cập nhật Cột ${res.assigneeCol} (dòng ${res.rowNumber}) trên Sheet "${res.sheetTitle}": ${res.specialist}`;
    }
    if (returnToExportMissingAfterDetail) {
      successMsg += ' — Bấm "← Quay lại DS thiếu CV" hoặc đóng cửa sổ để tiếp tục bổ sung / xuất Excel.';
    }
    setModalSpecialistMsg(successMsg, "success");
    showToast(successMsg, "success");
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    setModalSpecialistMsg("❌ " + msg, "error");
    showToast(msg, "error");
    if (err && err.status === 401) refreshWebGoogleOAuthStatus();
  } finally {
    modalSpecialistSaving = false;
    if (saveBtn) saveBtn.disabled = false;
    if (clearBtn) clearBtn.disabled = false;
    syncModalSpecialistEditorControls();
  }
}

function updateAssignmentStatusBadge(meta) {
  const badge = document.getElementById("settings-assign-status-badge");
  if (!badge) return;
  if (!meta) {
    badge.textContent = `Mặc định: Sheet "${HSMC.ASSIGNMENT_SHEET_NAME}"`;
    return;
  }
  if (!meta.sheetName) {
    badge.textContent = "Đã tắt đối chiếu phân công";
    return;
  }
  if (meta.found) {
    badge.textContent = `✅ Đã khớp ${fmtNum(meta.matchedDossiers)} hồ sơ · ${fmtNum(meta.specialistCount)} chuyên viên (Cột ${meta.detectedCols ? meta.detectedCols.codeCol : "B"}→${meta.detectedCols ? meta.detectedCols.assigneeCol : "C"})`;
  } else {
    badge.textContent = `ℹ️ Chưa tìm thấy tab "${meta.sheetName}"`;
  }
}

function updateNoResultStatusBadge(meta) {
  const badge = document.getElementById("settings-no-result-status-badge");
  if (!badge) return;
  if (!meta) {
    badge.textContent = `Mặc định: Sheet "${HSMC.NO_RESULT_SHEET_NAME}"`;
    return;
  }
  if (!meta.sheetName) {
    badge.textContent = "Đã tắt theo dõi Chưa KQ";
    return;
  }
  if (meta.found) {
    badge.textContent = `✅ Đã đọc "${meta.sheetName}": ${fmtNum(meta.totalRaw || 0)} dòng`;
  } else {
    badge.textContent = `ℹ️ Chưa tìm thấy tab "${meta.sheetName}"`;
  }
}

function renderColumnMappingForm(mapping, headers) {
  const container = document.getElementById("col-mapping-container");
  if (!container) return;
  container.innerHTML = "";

  const letters = [];
  for (let i = 0; i < 26; i++) letters.push(String.fromCharCode(65 + i));
  for (let i = 0; i < 26; i++) letters.push("A" + String.fromCharCode(65 + i));

  const colOptions = [];
  letters.forEach((colLetter, idx) => {
    const headerName = headers && headers[idx] ? ` (${headers[idx]})` : "";
    colOptions.push({ letter: colLetter, label: `${colLetter}${headerName}` });
  });

  HSMC.COLUMN_FIELDS.forEach((f) => {
    const item = document.createElement("div");
    item.className = "col-mapping-item";

    const label = document.createElement("div");
    label.className = "col-mapping-label";
    label.innerHTML = `${escapeHtml(f.label)} ${f.required ? '<span class="col-mapping-req">*</span>' : ''}`;

    const select = document.createElement("select");
    select.className = "col-mapping-select";
    select.dataset.field = f.key;
    select.addEventListener("change", () => { columnMappingDirty = true; });

    const currentLetter = (mapping[f.key] || f.defaultCol).toUpperCase();

    colOptions.forEach((opt) => {
      const optEl = document.createElement("option");
      optEl.value = opt.letter;
      optEl.textContent = opt.label;
      if (opt.letter === currentLetter) optEl.selected = true;
      select.appendChild(optEl);
    });

    item.appendChild(label);
    item.appendChild(select);
    container.appendChild(item);
  });
}

function renderStepTrackingForm(enabled, steps, headers) {
  const toggle = document.getElementById("settings-enable-step-tracking");
  const panel = document.getElementById("step-tracking-panel");
  if (toggle) toggle.checked = !!enabled;
  if (panel) panel.style.display = enabled ? "block" : "none";

  renderStepsTable(steps, headers);
}

function readStepsFromTable() {
  const result = [];
  document.querySelectorAll("#steps-tbody tr").forEach((r, idx) => {
    const input = r.querySelector(".step-input-text");
    const selects = r.querySelectorAll(".step-select-col");
    result.push({
      id: r.dataset.stepId || ("step_" + (idx + 1)),
      name: input ? input.value.trim() : "",
      dateCol: selects[0] ? selects[0].value : "",
      deadlineCol: selects[1] ? selects[1].value : ""
    });
  });
  return result;
}

function renderStepsTable(steps, headers) {
  const tbody = document.getElementById("steps-tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  const letters = [""];
  for (let i = 0; i < 26; i++) letters.push(String.fromCharCode(65 + i));
  for (let i = 0; i < 26; i++) letters.push("A" + String.fromCharCode(65 + i));

  const formatColOption = (l) => {
    if (!l) return "-- Không có --";
    const colIndex = HSMC.colLetterToIndex(l);
    const hName = headers && colIndex >= 0 && headers[colIndex] ? ` (${headers[colIndex]})` : "";
    return `${l}${hName}`;
  };

  steps.forEach((st, idx) => {
    const tr = document.createElement("tr");
    tr.dataset.stepId = st.id || ("step_" + (idx + 1));

    const tdIdx = document.createElement("td");
    tdIdx.style.textAlign = "center";
    tdIdx.style.fontWeight = "700";
    tdIdx.textContent = String(idx + 1);
    tr.appendChild(tdIdx);

    const tdName = document.createElement("td");
    const inputName = document.createElement("input");
    inputName.type = "text";
    inputName.className = "step-input-text";
    inputName.value = st.name || "";
    inputName.placeholder = `Bước ${idx + 1}...`;
    tdName.appendChild(inputName);
    tr.appendChild(tdName);

    const tdDate = document.createElement("td");
    const selDate = document.createElement("select");
    selDate.className = "step-select-col";
    letters.forEach((l) => {
      const opt = document.createElement("option");
      opt.value = l;
      opt.textContent = formatColOption(l);
      if (l === (st.dateCol || "").toUpperCase()) opt.selected = true;
      selDate.appendChild(opt);
    });
    tdDate.appendChild(selDate);
    tr.appendChild(tdDate);

    const tdDeadline = document.createElement("td");
    const selDeadline = document.createElement("select");
    selDeadline.className = "step-select-col";
    letters.forEach((l) => {
      const opt = document.createElement("option");
      opt.value = l;
      opt.textContent = formatColOption(l);
      if (l === (st.deadlineCol || "").toUpperCase()) opt.selected = true;
      selDeadline.appendChild(opt);
    });
    tdDeadline.appendChild(selDeadline);
    tr.appendChild(tdDeadline);

    const tdDel = document.createElement("td");
    tdDel.style.textAlign = "center";
    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "btn btn-danger btn-xs";
    btnDel.textContent = "✕";
    btnDel.title = "Xóa bước này";
    btnDel.addEventListener("click", () => {
      const latest = readStepsFromTable();
      latest.splice(idx, 1);
      stepDefinitions = latest;
      renderStepsTable(stepDefinitions, headers);
    });
    tdDel.appendChild(btnDel);
    tr.appendChild(tdDel);

    tbody.appendChild(tr);
  });
}

function renderCheckboxList(containerId, allItems, selectedItems, prefix) {
  const container = document.getElementById(containerId);
  container.innerHTML = "";
  const badgeId = prefix === "field" ? "settings-field-count-badge" : prefix === "status" ? "settings-status-count-badge" : "settings-sheet-count-badge";

  if (!allItems || allItems.length === 0) {
    container.innerHTML = `<div class="muted" style="padding: 10px;">Chưa có dữ liệu danh mục. Vui lòng bấm "Quét Cấu trúc, Sheet & Trạng thái".</div>`;
    updateCheckboxCountBadge(badgeId, 0, 0);
    return;
  }
  allItems.forEach((item) => {
    const checked = selectedItems.length === 0 || selectedItems.includes(item);
    const label = document.createElement("label");
    label.className = "checkbox-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = item;
    cb.checked = checked;
    cb.dataset.type = prefix;
    cb.addEventListener("change", () => updateCheckboxCountBadge(badgeId, container.querySelectorAll("input:checked").length, allItems.length));
    const span = document.createElement("span");
    span.textContent = item;
    label.appendChild(cb);
    label.appendChild(span);
    container.appendChild(label);
  });
  updateCheckboxCountBadge(badgeId, container.querySelectorAll("input:checked").length, allItems.length);
}

function updateCheckboxCountBadge(badgeId, selectedCount, totalCount) {
  const badge = document.getElementById(badgeId);
  if (!badge) return;
  if (badgeId === "settings-sheet-count-badge") {
    const container = document.getElementById("settings-sheets-container");
    const specialCount = container ? container.querySelectorAll("input[type='checkbox']:disabled").length : 0;
    if (specialCount > 0) {
      badge.textContent = `${selectedCount}/${totalCount} hồ sơ · +${specialCount} tách riêng`;
      badge.title = `Tổng cộng ${totalCount + specialCount} trang tính trong Google Sheets (${totalCount} tab hồ sơ + ${specialCount} tab đọc riêng)`;
      return;
    }
    badge.title = "";
  }
  badge.textContent = `${selectedCount}/${totalCount} đã chọn`;
}

function renderSheetsChecklist(dossierSheets, selectedDossierSheets, opts) {
  const container = document.getElementById("settings-sheets-container");
  if (!container) return;
  opts = opts || {};
  const list = Array.isArray(dossierSheets) ? dossierSheets : [];
  const selected = Array.isArray(selectedDossierSheets) ? selectedDossierSheets : [];
  const hiddenSet = new Set(Array.isArray(opts.hiddenSheets) ? opts.hiddenSheets : []);
  const allScanned = Array.isArray(opts.allScannedSheets) ? opts.allScannedSheets : [];
  const assignName = String(opts.assignSheetName || "").trim();
  const nrName = String(opts.noResultSheetName || "").trim();

  // Thu thập các tab đặc biệt (Phân công / Chưa KQ) đã quét thấy để hiển thị rõ đủ tổng số tab của file
  const specialItems = [];
  const seenSpecial = new Set();
  const pushSpecial = (name, role) => {
    const clean = String(name || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seenSpecial.has(key)) return;
    seenSpecial.add(key);
    specialItems.push({ name: clean, role });
  };
  allScanned.forEach((s) => {
    if (assignName && HSMC.isAssignmentSheetName(s, assignName)) pushSpecial(s, "assign");
    else if (nrName && HSMC.isNoResultSheetName(s, nrName)) pushSpecial(s, "no-result");
  });
  if (opts.assignFound && assignName) pushSpecial(assignName, "assign");
  if (opts.noResultFound && nrName) pushSpecial(nrName, "no-result");

  container.innerHTML = "";
  if (list.length === 0 && specialItems.length === 0) {
    container.innerHTML = `<div class="muted" style="padding: 10px;">Chưa có dữ liệu danh mục. Vui lòng bấm "Quét Cấu trúc, Sheet & Trạng thái".</div>`;
    updateCheckboxCountBadge("settings-sheet-count-badge", 0, 0);
    return;
  }

  list.forEach((item) => {
    const checked = selected.length === 0 || selected.includes(item);
    const label = document.createElement("label");
    label.className = "checkbox-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = item;
    cb.checked = checked;
    cb.dataset.type = "sheet";
    cb.addEventListener("change", () => {
      const enabled = container.querySelectorAll("input[type='checkbox']:not(:disabled)");
      const active = container.querySelectorAll("input[type='checkbox']:not(:disabled):checked");
      updateCheckboxCountBadge("settings-sheet-count-badge", active.length, enabled.length);
    });
    const span = document.createElement("span");
    span.textContent = item;
    label.appendChild(cb);
    label.appendChild(span);
    if (hiddenSet.has(item)) {
      const hBadge = document.createElement("span");
      hBadge.className = "sheet-role-badge role-hidden";
      hBadge.textContent = "ẩn";
      hBadge.title = "Trang tính đang ẩn trong Google Sheets";
      label.appendChild(hBadge);
    }
    container.appendChild(label);
  });

  specialItems.forEach((sp) => {
    const label = document.createElement("label");
    label.className = "checkbox-item checkbox-item-special";
    label.title = sp.role === "assign"
      ? "Tab được tách riêng để ghép Chuyên viên phụ trách (không gộp vào danh sách hồ sơ chính)"
      : "Tab được tách riêng cho tab 📎 Chưa KQ (không gộp vào danh sách hồ sơ chính)";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = sp.name;
    cb.checked = false;
    cb.disabled = true;
    cb.dataset.type = "sheet-special";
    const span = document.createElement("span");
    span.textContent = sp.name;
    const roleBadge = document.createElement("span");
    roleBadge.className = sp.role === "assign" ? "sheet-role-badge" : "sheet-role-badge role-no-result";
    roleBadge.textContent = sp.role === "assign" ? "Tách riêng · Phân công" : "Tách riêng · Chưa KQ";
    label.appendChild(cb);
    label.appendChild(span);
    if (hiddenSet.has(sp.name)) {
      const hBadge = document.createElement("span");
      hBadge.className = "sheet-role-badge role-hidden";
      hBadge.textContent = "ẩn";
      label.appendChild(hBadge);
    }
    label.appendChild(roleBadge);
    container.appendChild(label);
  });

  const enabled = container.querySelectorAll("input[type='checkbox']:not(:disabled)");
  const active = container.querySelectorAll("input[type='checkbox']:not(:disabled):checked");
  updateCheckboxCountBadge("settings-sheet-count-badge", active.length, enabled.length);
}

function getSelectedCheckboxes(containerId) {
  return Array.from(document.querySelectorAll(`#${containerId} input[type='checkbox']:not(:disabled):checked`)).map((cb) => cb.value);
}

function setAllCheckboxes(containerId, badgeId, checked) {
  const boxes = document.querySelectorAll(`#${containerId} input[type='checkbox']:not(:disabled)`);
  boxes.forEach((cb) => (cb.checked = checked));
  updateCheckboxCountBadge(badgeId, checked ? boxes.length : 0, boxes.length);
}

function setSettingsMessage(text, type) {
  const el = document.getElementById("settings-status-msg");
  el.textContent = text;
  el.className = "settings-msg " + (type ? "msg-" + type : "");
}

// ----------------------------------------------------
// MODAL CHI TIẾT HỒ SƠ
// ----------------------------------------------------
function openDetailModal(code, autoOpenEditor, isNoResultCtx) {
  const fromNoResult = !!isNoResultCtx;
  const item = fromNoResult
    ? (noResultDossiers.find((d) => d.maHoSo === code) || allDossiers.find((d) => d.maHoSo === code) || currentAlerts.find((d) => d.maHoSo === code))
    : (allDossiers.find((d) => d.maHoSo === code) || currentAlerts.find((d) => d.maHoSo === code) || noResultDossiers.find((d) => d.maHoSo === code));
  if (!item) return;
  currentModalDossierCode = item.maHoSo || "";
  currentModalIsNoResult = fromNoResult || !!item._isNoResult;
  modalSpecialistSaving = false;
  document.getElementById("modal-title").textContent = `Hồ sơ: ${item.maHoSo || ""}`;
  const isWorking = item.calcMethod === "Ngày làm việc";
  const unitStr = isWorking ? "ngày làm việc" : "ngày";
  const hasTotal = item.totalDays !== null && item.totalDays !== undefined && item.totalDays > 0;
  const totalDisp = hasTotal
    ? `${String(Math.round(item.totalDays * 10) / 10).replace(".", ",")} ${unitStr}`
    : (item.totalMinutes > 0 ? HSMC.formatMinutesVN(item.totalMinutes) : "");
  const procTxt = totalDisp ? ` (Quy trình: ${totalDisp})` : "";
  let remain;
  if (isFinished(item)) {
    remain = escapeHtml(`Đã kết thúc${procTxt}`);
  } else {
    const dl = HSMC.formatDeadlineDisplay(item, new Date(), cachedHolidaySet);
    const fullText = dl.text + (dl.sub ? ` ${dl.sub}` : "") + (dl.diffMs !== null && item.calcMethod ? ` · ${item.calcMethod}` : "");
    remain = escapeHtml(fullText);
  }

  let stepTimelineHtml = "";
  if (item.stepDetails && item.stepDetails.length > 0) {
    stepTimelineHtml = `
      <div class="detail-box">
        <div class="detail-label">TIẾN ĐỘ QUY TRÌNH TỪNG BƯỚC</div>
        ${item.delayedStep ? `<div class="tag tag-danger" style="margin-bottom: 8px;">⚠️ Trễ tại: <b>${escapeHtml(item.delayedStep)}</b></div>` : ''}
        <div class="step-timeline">
          ${item.stepDetails.map((st) => {
            const statusLabel = st.status === 'COMPLETED' ? '<span class="tag tag-success">Đã hoàn thành</span>'
              : st.status === 'DELAYED' ? '<span class="tag tag-danger">Quá hạn</span>'
              : st.status === 'IN_PROGRESS' ? '<span class="tag tag-info">Đang xử lý</span>'
              : '<span class="tag">Chờ xử lý</span>';
            return `
              <div class="step-timeline-item ${st.status}">
                <div>
                  <b>${escapeHtml(st.name)}</b>
                  <div class="cell-sub">
                    ${st.actualDate ? `Thực tế: ${escapeHtml(st.actualDate)}` : 'Chưa có ngày thực tế'}
                    ${st.deadlineDate ? ` · Hạn bước: ${escapeHtml(st.deadlineDate)}` : ''}
                  </div>
                </div>
                <div>${statusLabel}</div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  const lockReason = HSMC.getSpecialistEditLockReason(item);
  const isLocked = !!lockReason;
  const editPencilBtnHtml = isLocked
    ? `<button type="button" class="btn-pencil-edit locked" disabled title="Đã khóa phân công đối với hồ sơ &quot;${escapeHtml(lockReason)}&quot;">🔒 ✏️</button>`
    : `<button type="button" id="modal-btn-edit-specialist" class="btn-pencil-edit" title="Chỉnh sửa chuyên viên phụ trách &amp; cập nhật lên Google Sheet">✏️</button>`;

  const knownSpecialists = collectRealSpecialists();
  const currentRawSpec = item.chuyenVien ? String(item.chuyenVien).trim() : "";
  const chipsHtml = knownSpecialists.length
    ? knownSpecialists.map((s) => `<button type="button" class="specialist-chip ${s === currentRawSpec ? "active" : ""}" data-specialist="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join("")
    : `<span class="muted" style="font-size: 11.5px;">Chưa có chuyên viên nào trong Sheet "Phân công". Hãy nhập tên mới bên dưới.</span>`;

  document.getElementById("modal-content").innerHTML = `
    <div class="detail-grid">
      <div><div class="detail-label">CHỦ HỒ SƠ</div><div class="detail-value strong">${escapeHtml(item.chuHoSo || "---")}</div></div>
      <div><div class="detail-label">NGƯỜI NỘP / LIÊN HỆ</div><div class="detail-value">${escapeHtml(item.nguoiNop || "---")} (${escapeHtml(item.soDienThoai || "Không có SĐT")})</div></div>
    </div>
    <div class="detail-block"><div class="detail-label">TÊN THỦ TỤC HÀNH CHÍNH</div><div class="detail-value primary">${escapeHtml(item.tenThuTuc || "---")}</div></div>
    <div class="detail-grid">
      <div><div class="detail-label">LĨNH VỰC</div><div class="detail-value">${escapeHtml(item.tenLinhVuc || "---")}</div></div>
      <div><div class="detail-label">TRẠNG THÁI HỒ SƠ</div><div>${getStatusBadge(item.trangThaiHoSo)}</div></div>
    </div>
    <div class="detail-grid">
      <div><div class="detail-label">TRANG TÍNH (SHEET) NGUỒN</div><div class="detail-value"><span class="badge-pill badge-total" style="font-size: 11.5px; font-weight: 600;">📑 ${escapeHtml(item.sheetName || "Nhập DL")}</span>${item.allSourceSheets && item.allSourceSheets.length > 1 ? `<span class="cell-sub" style="margin-left: 8px;">(Có ở ${item.allSourceSheets.length} sheet: ${item.allSourceSheets.map(s => escapeHtml(s)).join(', ')})</span>` : ''}</div></div>
      <div>
        <div class="detail-label">CHUYÊN VIÊN PHỤ TRÁCH</div>
        <div class="detail-value specialist-row-inline">
          <span id="modal-specialist-badge-host">${renderSpecialistBadgeHtml(item, true)}</span>
          ${editPencilBtnHtml}
        </div>
      </div>
    </div>
    ${isLocked ? "" : `
    <div id="modal-specialist-editor" class="specialist-editor-card" style="display: none;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-size: 12px; font-weight: 700; color: #1e3a8a;">✏️ Cập nhật Chuyên viên lên Sheet "${escapeHtml(assignSheetNameConfig || HSMC.ASSIGNMENT_SHEET_NAME)}"</span>
        <span style="font-size: 11px; color: #64748b;">Mã HS: <b>${escapeHtml(item.maHoSo || "")}</b></span>
      </div>
      <div id="modal-specialist-oauth-strip" class="specialist-editor-auth"></div>
      <div style="font-size: 11.5px; font-weight: 600; color: #475569;">Chọn nhanh chuyên viên đã có:</div>
      <div id="modal-specialist-chips" class="specialist-chips-wrap">${chipsHtml}</div>
      <div class="specialist-editor-controls">
        <input type="text" id="modal-specialist-input" value="${escapeHtml(currentRawSpec)}" placeholder="Chọn nhanh ở trên hoặc nhập tên chuyên viên mới..." autocomplete="off">
        <button type="button" id="modal-btn-save-specialist" class="btn btn-primary btn-sm">${currentRawSpec ? "💾 Lưu lên Google Sheet" : "💾 Lưu chuyên viên"}</button>
        <button type="button" id="modal-btn-clear-specialist" class="btn btn-secondary btn-sm" title="Xóa trắng ô nhập để trả hồ sơ về Chưa phân công">🧹 Xóa trắng</button>
        <button type="button" id="modal-btn-cancel-specialist" class="btn btn-secondary btn-sm">Hủy</button>
      </div>
      <div id="modal-specialist-msg" class="specialist-editor-msg" role="status" aria-live="polite"></div>
    </div>
    `}
    <div class="detail-box">
      <div class="detail-label">TIẾN ĐỘ & THỜI HẠN XỬ LÝ</div>
      <div class="detail-grid three">
        <div><b>Tiếp nhận:</b><br>${escapeHtml(item.ngayTiepNhan || "---")}</div>
        <div><b>Hẹn trả:</b><br>${escapeHtml(item.ngayHenTra || "---")}</div>
        <div><b>Kết thúc:</b><br>${escapeHtml(item.ngayKetThuc || "Chưa có")}</div>
      </div>
      <div class="detail-progress">
        <div><b>Tiến độ quy trình:</b> ${getStatusBadge(item.formulaStatus)}</div>
        <div class="muted">Thời gian còn lại: <b>${remain}</b></div>
      </div>
    </div>
    ${stepTimelineHtml}
    ${item.noiDung ? `<div class="detail-block"><div class="detail-label">NỘI DUNG YÊU CẦU</div><div class="detail-note">${escapeHtml(item.noiDung)}</div></div>` : ""}
  `;

  const portalUrl = currentModalIsNoResult
    ? HSMC.buildDossierProcessingUrl(item.maHoSo)
    : HSMC.buildDossierSearchUrl(item.maHoSo);
  const portalBtn = document.getElementById("modal-btn-open-portal");
  const portalLabel = document.getElementById("modal-btn-open-portal-label");
  if (portalBtn) {
    portalBtn.href = portalUrl;
    portalBtn.title = currentModalIsNoResult
      ? `Mở trực tiếp hồ sơ xử lý ${item.maHoSo || ""} trên Một Cửa điện tử (/processing)`
      : `Chuyển sang trang kết quả tìm kiếm hồ sơ ${item.maHoSo || ""} trên Hệ thống Một Cửa điện tử`;
  }
  if (portalLabel) {
    portalLabel.textContent = currentModalIsNoResult ? "🌐 Mở xử lý trên Một Cửa" : "🌐 Mở trên Một Cửa";
  }

  const vpdtUrl = HSMC.buildVpdtSearchUrl(item.chuHoSo, item.nguoiNop);
  const vpdtBtn = document.getElementById("modal-btn-open-vpdt");
  if (vpdtBtn) {
    if (vpdtUrl) {
      const kw = String(item.chuHoSo || "").trim() || String(item.nguoiNop || "").trim();
      vpdtBtn.href = vpdtUrl;
      vpdtBtn.title = `Tra cứu văn bản trên VPDT Đồng Tháp theo: ${kw}`;
      vpdtBtn.style.display = "inline-flex";
    } else {
      vpdtBtn.style.display = "none";
    }
  }

  openModal("detail-modal");
  if (autoOpenEditor && !isLocked) {
    const editor = document.getElementById("modal-specialist-editor");
    if (editor) {
      editor.style.display = "block";
      setModalSpecialistMsg("", "");
      refreshWebGoogleOAuthStatus();
      syncModalSpecialistEditorControls();
      const inp = document.getElementById("modal-specialist-input");
      if (inp) { inp.focus(); inp.select(); }
    }
  }
}

function openModal(id) {
  const m = document.getElementById(id);
  if (!m) return;
  m.style.display = "flex";
  const btn = m.querySelector(".modal-close");
  if (btn) btn.focus();
}
function closeModal(id) {
  const m = document.getElementById(id);
  if (m) m.style.display = "none";
  if (id === "detail-modal") {
    const backBtn = document.getElementById("btn-back-to-export-missing");
    if (backBtn) backBtn.style.display = "none";
    if (returnToExportMissingAfterDetail) {
      returnToExportMissingAfterDetail = false;
      if (typeof pendingExportAction === "function" && Array.isArray(pendingExportMissingList)) {
        checkMissingSpecialistsBeforeExport(pendingExportMissingList, pendingExportAction, { isReturn: true });
      }
    }
  }
}

// ----------------------------------------------------
// NẠP DỮ LIỆU TỪ BỘ NHỚ & HIỂN THỊ
// ----------------------------------------------------
function loadAllData(callback) {
  Storage.get([
    "currentAlerts", "allDossiers", "noResultDossiers", "noResultMeta", "noResultSheetName",
    "lastCheckTime", "lastSheetUrl", "sheetUrl", "lastCheckError", "checkInterval",
    "columnMapping", "enableStepTracking", "stepDefinitions", "sheetHeaders", "selectedSheets",
    "availableFields", "selectedFields",
    "extraHolidays", "autoHolidays", "assignmentMeta",
    "assignmentSheetName", "assignmentCodeCol", "assignmentAssigneeCol", "googleOAuthClientId"
  ], (data) => {
    lastAssignmentMeta = data.assignmentMeta || null;
    assignSheetNameConfig = data.assignmentSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : String(data.assignmentSheetName || "").trim();
    assignCodeColConfig = data.assignmentCodeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol;
    assignAssigneeColConfig = data.assignmentAssigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol;
    noResultMeta = data.noResultMeta || null;
    noResultSheetNameConfig = data.noResultSheetName === undefined ? HSMC.NO_RESULT_SHEET_NAME : String(data.noResultSheetName || "").trim();
    googleOAuthClientId = data.googleOAuthClientId || "";
    updateAssignmentStatusBadge(lastAssignmentMeta);
    updateNoResultStatusBadge(noResultMeta);
    cachedHolidaySet = HSMC.parseHolidayList(
      data.extraHolidays === undefined ? HSMC.DEFAULT_EXTRA_HOLIDAYS : data.extraHolidays,
      data.autoHolidays
    );
    if (Array.isArray(data.selectedSheets) && data.selectedSheets.length > 0) {
      selectedSheets = data.selectedSheets;
    }
    currentAlerts = data.currentAlerts || [];
    allDossiers = data.allDossiers || [];
    noResultDossiers = data.noResultDossiers || [];
    lastCheckTimeIso = data.lastCheckTime || null;
    lastCheckErrorMsg = data.lastCheckError || null;
    const parsedInt = parseInt(data.checkInterval, 10);
    checkIntervalMin = !isNaN(parsedInt) && parsedInt >= 0 ? parsedInt : HSMC.DEFAULTS.checkInterval;
    sheetUrl = data.sheetUrl || data.lastSheetUrl || "";
    columnMapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING, data.columnMapping || {});
    if (Array.isArray(data.sheetHeaders) && data.sheetHeaders.length) {
      detectedSheetHeaders = data.sheetHeaders;
      if (sheetUrl) scannedSheetUrl = sheetUrl;
    }
    enableStepTracking = !!data.enableStepTracking;
    stepDefinitions = Array.isArray(data.stepDefinitions) && data.stepDefinitions.length > 0
      ? data.stepDefinitions
      : HSMC.DEFAULT_WORKFLOW_STEPS.map((s) => Object.assign({}, s));

    if (!sheetUrl) {
      try { sheetUrl = localStorage.getItem("hoSoMotCua_savedSheetUrl") || ""; } catch (e) {}
    }

    document.getElementById("banner-sheet-missing").style.display = sheetUrl ? "none" : "flex";

    const errBanner = document.getElementById("banner-error");
    if (data.lastCheckError) {
      document.getElementById("banner-error-text").textContent = data.lastCheckError;
      errBanner.style.display = "flex";
    } else {
      errBanner.style.display = "none";
    }

    const hasLoaded = Array.isArray(allDossiers) && allDossiers.length > 0;
    const expired = currentAlerts.filter((a) => a.alertStatus === "HẾT HẠN").length;
    const warning = currentAlerts.length - expired;
    document.getElementById("badge-expired").textContent = hasLoaded ? `● Hết hạn: ${fmtNum(expired)}` : "● Hết hạn: —";
    document.getElementById("badge-warning").textContent = hasLoaded ? `▲ Sắp hết hạn: ${fmtNum(warning)}` : "▲ Sắp hết hạn: —";
    document.getElementById("badge-total-alerts").textContent = hasLoaded ? `Tổng cảnh báo: ${fmtNum(currentAlerts.length)}` : "Tổng cảnh báo: —";

    const navAlertBadge = document.getElementById("nav-alert-count");
    const navAllBadge = document.getElementById("nav-all-count");
    if (navAlertBadge) {
      navAlertBadge.textContent = fmtNum(currentAlerts.length);
      navAlertBadge.style.display = hasLoaded ? "inline-flex" : "none";
    }
    if (navAllBadge) {
      navAllBadge.textContent = fmtNum(allDossiers.length);
      navAllBadge.style.display = hasLoaded ? "inline-flex" : "none";
    }

    document.getElementById("last-check-text").textContent = lastCheckTimeIso
      ? `Cập nhật lúc: ${HSMC.formatDateTimeVN(lastCheckTimeIso)}`
      : (sheetUrl ? "Đang chờ kết nối…" : "Chưa cấu hình Google Sheet");

    const shortTime = formatShortTimeVN(lastCheckTimeIso);
    if (!sheetUrl) {
      updateHeaderStatusLine("missing", "Chưa cấu hình Google Sheet", "Bấm ⚙️ để dán liên kết Google Sheet");
    } else if (data.lastCheckError) {
      const errTime = shortTime ? ` lúc ${shortTime}` : "";
      updateHeaderStatusLine("error", `Mất kết nối${errTime} · Bấm Cập nhật`, data.lastCheckError);
    } else if (allDossiers.length > 0 || lastCheckTimeIso) {
      const id = HSMC.getSheetId(sheetUrl);
      const sheetsList = Array.isArray(selectedSheets) && selectedSheets.length ? selectedSheets : [HSMC.SHEET_NAME];
      const sheetDesc = sheetsList.length === 1
        ? `trang '${sheetsList[0]}'`
        : `${sheetsList.length} trang (${sheetsList.slice(0, 2).join(", ")}${sheetsList.length > 2 ? "…" : ""})`;
      const assignSummary = lastAssignmentMeta && lastAssignmentMeta.found
        ? ` · Phân công: ${fmtNum(lastAssignmentMeta.matchedDossiers)} HS / ${fmtNum(lastAssignmentMeta.specialistCount)} CV`
        : "";
      const fullTooltip = `Google Sheet ${id ? id.slice(0, 12) + "…" : ""} · ${sheetDesc}${assignSummary}`;
      const statusMsg = shortTime
        ? `Kết nối lúc ${shortTime} · ${fmtNum(allDossiers.length)} hồ sơ`
        : `Đã kết nối · ${fmtNum(allDossiers.length)} hồ sơ`;
      updateHeaderStatusLine("ok", statusMsg, fullTooltip);
    } else {
      updateHeaderStatusLine("idle", "Đang chờ kết nối Google Sheet…", "Đang chuẩn bị tải dữ liệu");
    }

    const availFieldsForAlerts = (Array.isArray(data.availableFields) && data.availableFields.length)
      ? data.availableFields
      : uniqueSorted(allDossiers, "tenLinhVuc");
    const selFieldsForAlerts = Array.isArray(data.selectedFields)
      ? data.selectedFields
      : (Array.isArray(HSMC.DEFAULT_SELECTED_FIELDS) ? HSMC.DEFAULT_SELECTED_FIELDS : availFieldsForAlerts);
    activeSelectedFields = selFieldsForAlerts.slice();
    renderCheckboxList("settings-fields-container", availFieldsForAlerts, selFieldsForAlerts, "field");

    populateLookupDropdowns();
    renderAlertsTable();
    renderNoResultTable();
    if (document.getElementById("view-lookup").style.display !== "none") renderLookupTable();
    if (document.getElementById("view-analytics").style.display !== "none") renderAnalytics();
    if (callback) callback();
  });
}

// ----------------------------------------------------
// TÍNH NĂNG WEB: THÔNG BÁO WEB & PWA INSTALL
// ----------------------------------------------------
function sendWebNotification(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const opts = {
    body: body,
    icon: "/icons/icon192.png",
    badge: "/icons/icon48.png",
    tag: tag || "hsmc-alert",
    renotify: true
  };
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.ready
      .then((reg) => reg && typeof reg.showNotification === "function" ? reg.showNotification(title, opts) : Promise.reject(new Error("no-sw")))
      .catch(() => {
        try {
          new Notification(title, opts);
        } catch (e) {}
      });
    return;
  }
  try {
    new Notification(title, opts);
  } catch (e) {}
}

function updateWebNotificationButton() {
  const btn = document.getElementById("btn-web-notify-toggle");
  if (!btn || !("Notification" in window)) return;
  if (Notification.permission === "granted") {
    btn.innerHTML = `🔔<span class="btn-label"> Thông báo: Bật</span>`;
    btn.className = "btn btn-success btn-sm btn-hide-mobile-label";
  } else if (Notification.permission === "denied") {
    btn.innerHTML = `🔕<span class="btn-label"> Thông báo: Chặn</span>`;
    btn.className = "btn btn-secondary btn-sm btn-hide-mobile-label";
  } else {
    btn.innerHTML = `🔔<span class="btn-label"> Thông báo</span>`;
    btn.className = "btn btn-secondary btn-sm btn-hide-mobile-label";
  }
}

let deferredPwaPrompt = null;
async function triggerPwaInstall() {
  if (!deferredPwaPrompt) {
    showToast("💡 Nếu trình duyệt hỗ trợ, hãy bấm biểu tượng Cài đặt trên thanh địa chỉ hoặc Menu (⋮) → Cài đặt ứng dụng.", "info");
    return;
  }
  deferredPwaPrompt.prompt();
  const { outcome } = await deferredPwaPrompt.userChoice;
  if (outcome === "accepted") {
    showToast("🎉 Đang cài đặt ứng dụng Hồ Sơ Một Cửa...", "success");
  }
  deferredPwaPrompt = null;
  const btn = document.getElementById("btn-pwa-install");
  if (btn) btn.style.display = "none";
}

// ----------------------------------------------------
// KHỞI TẠO
// ----------------------------------------------------
function on(id, evt, fn) {
  const el = document.getElementById(id);
  if (el) el.addEventListener(evt, fn);
}

document.addEventListener("DOMContentLoaded", () => {
  document.body.classList.add("mode-web");

  document.querySelectorAll(".faq-answer").forEach((a) => (a.style.display = "none"));

  loadAllData(() => {
    if (isDataStale()) refreshNow({ notify: true });
  });
  startAutoRefresh();

  // Tabs
  on("tab-alerts-btn", "click", () => switchTab("alerts"));
  on("tab-no-result-btn", "click", () => switchTab("no-result"));
  on("tab-lookup-btn", "click", () => switchTab("lookup"));
  on("tab-analytics-btn", "click", () => switchTab("analytics"));
  on("tab-settings-btn", "click", () => {
    const d = document.getElementById("view-settings");
    if (d && d.style.display !== "none") closeDrawer("view-settings");
    else openDrawer("view-settings");
  });
  on("tab-guide-btn", "click", () => {
    const d = document.getElementById("view-guide");
    if (d && d.style.display !== "none") closeDrawer("view-guide");
    else openDrawer("view-guide");
  });
  on("btn-go-settings-tab", "click", () => switchTab("settings"));
  on("btn-error-settings", "click", () => switchTab("settings"));
  on("btn-sw-reload", "click", () => window.location.reload());
  if (location.hash === "#settings") switchTab("settings");
  else if (location.hash === "#guide") switchTab("guide");
  else if (location.hash === "#no-result") switchTab("no-result");

  // Tab 2: Chưa KQ controls
  on("nr-search-input", "input", (e) => {
    noResultSearch = e.target.value;
    renderNoResultTable();
  });
  on("nr-filter-specialist", "change", (e) => {
    noResultSpecialist = e.target.value;
    renderNoResultTable();
  });
  on("nr-btn-copy-reminder", "click", copyNoResultReminder);
  on("nr-btn-export-excel", "click", exportNoResultExcel);
  on("nr-btn-change-fields", "click", () => {
    switchTab("alerts");
    const panel = document.getElementById("alerts-fields-panel");
    if (panel) {
      panel.open = true;
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  // Nút Mã hồ sơ / Chi tiết / Sắp xếp cột
  document.querySelector(".main-content").addEventListener("click", (e) => {
    const sortTh = e.target.closest("th.sortable[data-sort-table]");
    if (sortTh) {
      toggleTableSort(sortTh.dataset.sortTable, sortTh.dataset.sortKey, sortTh.dataset.sortDefault);
      return;
    }
    const colLBtn = e.target.closest("[data-col-l-status]");
    if (colLBtn) {
      const val = colLBtn.getAttribute("data-col-l-status") || "";
      analyticsStatusDetailColL = analyticsStatusDetailColL === val ? "" : val;
      analyticsStatusDetailPage = 1;
      renderStatusDetailTable();
      return;
    }
    const filterSpecBtn = e.target.closest("[data-filter-specialist-proc]");
    if (filterSpecBtn) {
      const targetSpec = filterSpecBtn.dataset.filterSpecialistProc || "";
      analyticsSpecialistProcFilter = analyticsSpecialistProcFilter === targetSpec ? "" : targetSpec;
      const sel = document.getElementById("specialist-proc-filter");
      if (sel) sel.value = analyticsSpecialistProcFilter;
      renderSpecialistProcTable(getFilteredAnalyticsDossiers());
      const procCard = document.getElementById("specialist-proc-filter");
      if (procCard) procCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    const codeBtn = e.target.closest(".code, .btn-view-detail");
    if (codeBtn && codeBtn.dataset.code) {
      openDetailModal(codeBtn.dataset.code, false, codeBtn.dataset.noResult === "1");
      return;
    }
    const drill = e.target.closest("[data-drill-status]");
    if (drill) {
      openStatusDetailTab(
        drill.dataset.drillStatus,
        drill.dataset.drillProc,
        drill.dataset.drillDomain,
        drill.dataset.drillSpecialist || ""
      );
    }
  });
  document.querySelector(".main-content").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      if (e.target.matches("th.sortable[data-sort-table]")) {
        e.preventDefault();
        toggleTableSort(e.target.dataset.sortTable, e.target.dataset.sortKey, e.target.dataset.sortDefault);
      } else if (e.target.matches("[data-drill-status]")) {
        e.preventDefault();
        e.target.click();
      }
    }
  });
  document.querySelector(".main-content").addEventListener("change", (e) => {
    const sel = e.target.closest("select.mobile-sort-select[data-sort-table]");
    if (!sel) return;
    const val = String(sel.value || "");
    if (!val) {
      applyDirectTableSort(sel.dataset.sortTable, null, null);
      return;
    }
    const [key, dir] = val.split(":");
    applyDirectTableSort(sel.dataset.sortTable, key, dir || "asc");
  });

  // Hướng dẫn
  document.querySelectorAll(".guide-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-guide-target");
      document.querySelectorAll(".guide-nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".guide-section").forEach((sec) => sec.classList.toggle("active", sec.id === targetId));
    });
  });
  on("guide-hero-btn-install", "click", triggerPwaInstall);
  on("guide-hero-btn-settings", "click", () => switchTab("settings"));
  document.querySelectorAll(".faq-question").forEach((q) => {
    q.addEventListener("click", () => {
      const ans = q.nextElementSibling;
      if (!ans) return;
      const hidden = ans.style.display === "none";
      ans.style.display = hidden ? "block" : "none";
      const arrow = q.querySelector("span:last-child");
      if (arrow) arrow.textContent = hidden ? "▲" : "▼";
    });
  });

  // Tab 1
  on("alert-search-input", "input", (e) => {
    alertSearch = e.target.value;
    renderAlertsTable();
  });
  on("alert-filter-specialist", "change", (e) => {
    alertSpecialist = e.target.value;
    renderAlertsTable();
  });
  [["btn-filter-alert-all", "all"], ["btn-filter-alert-expired", "HẾT HẠN"], ["btn-filter-alert-near", "SẮP HẾT HẠN"]].forEach(([id, val]) => {
    on(id, "click", (e) => {
      alertFilter = val;
      document.querySelectorAll("#alert-filter-group .seg-btn").forEach((b) => b.classList.toggle("active", b === e.currentTarget));
      renderAlertsTable();
    });
  });

  // Tab 2
  on("lookup-search-input", "input", (e) => { lookupSearch = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("lookup-filter-sheet", "change", (e) => { lookupSheet = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("lookup-filter-field", "change", (e) => { lookupField = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("lookup-filter-specialist", "change", (e) => { lookupSpecialist = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("lookup-filter-status", "change", (e) => { lookupStatus = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("lookup-filter-progress", "change", (e) => { lookupProgress = e.target.value; lookupPage = 1; renderLookupTable(); });
  on("btn-prev-page", "click", () => { lookupPage--; renderLookupTable(); });
  on("btn-next-page", "click", () => { lookupPage++; renderLookupTable(); });
  on("btn-reset-filters", "click", () => {
    ["lookup-search-input", "lookup-filter-sheet", "lookup-filter-field", "lookup-filter-specialist", "lookup-filter-status", "lookup-filter-progress"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
    lookupSearch = lookupSheet = lookupField = lookupSpecialist = lookupStatus = lookupProgress = "";
    lookupPage = 1;
    renderLookupTable();
  });

  // Tab 3
  on("analytics-date-from", "change", (e) => { analyticsDateUserModified = true; analyticsDateFrom = e.target.value; renderAnalytics(); });
  on("analytics-date-to", "change", (e) => { analyticsDateUserModified = true; analyticsDateTo = e.target.value; renderAnalytics(); });
  on("analytics-domain-select", "change", (e) => { analyticsDomain = e.target.value; renderAnalytics(); });
  on("analytics-specialist-select", "change", (e) => { analyticsSpecialist = e.target.value; renderAnalytics(); });
  on("analytics-sheet-select", "change", (e) => { analyticsSheet = e.target.value; renderAnalytics(); });
  on("specialist-only-assigned-toggle", "change", (e) => {
    analyticsSpecialistOnlyAssigned = !!e.target.checked;
    const filtered = getFilteredAnalyticsDossiers();
    renderSpecialistSummaryTable(filtered);
    renderSpecialistProcTable(filtered);
  });
  on("specialist-proc-filter", "change", (e) => { analyticsSpecialistProcFilter = e.target.value; renderSpecialistProcTable(getFilteredAnalyticsDossiers()); });
  on("specialist-proc-search", "input", (e) => { analyticsSpecialistProcSearch = e.target.value; renderSpecialistProcTable(getFilteredAnalyticsDossiers()); });
  on("specialist-proc-reset-btn", "click", () => {
    analyticsSpecialistProcFilter = "";
    analyticsSpecialistProcSearch = "";
    const sel = document.getElementById("specialist-proc-filter");
    const inp = document.getElementById("specialist-proc-search");
    if (sel) sel.value = "";
    if (inp) inp.value = "";
    renderSpecialistProcTable(getFilteredAnalyticsDossiers());
  });
  on("analytics-btn-this-month", "click", () => {
    const now = new Date();
    analyticsDateUserModified = true;
    analyticsDateFrom = formatDateToYMD(new Date(now.getFullYear(), now.getMonth(), 1));
    analyticsDateTo = formatDateToYMD(now);
    renderAnalytics();
  });
  on("analytics-btn-last-30", "click", () => {
    const now = new Date();
    const from = new Date(now);
    from.setDate(from.getDate() - 29);
    analyticsDateUserModified = true;
    analyticsDateFrom = formatDateToYMD(from);
    analyticsDateTo = formatDateToYMD(now);
    renderAnalytics();
  });
  on("analytics-btn-all-time", "click", () => {
    analyticsDateUserModified = true;
    analyticsDateFrom = "";
    analyticsDateTo = "";
    renderAnalytics();
  });
  on("analytics-btn-export-excel", "click", exportAnalyticsExcel);
  on("status-detail-export-btn", "click", exportStatusDetailExcel);

  [["subtab-charts-btn", "charts"], ["subtab-domain-summary-btn", "domain"], ["subtab-matrix-btn", "matrix"],
   ["subtab-procedure-detail-btn", "procedure"], ["subtab-specialist-btn", "specialist"], ["subtab-status-detail-btn", "status-detail"]].forEach(([id, key]) => {
    on(id, "click", () => switchAnalyticsSubtab(key));
  });

  [["bento-card-total", "all"], ["bento-card-success", "HT đúng/trước"], ["bento-card-processing", "Đang XL"],
   ["bento-card-warning", "Sắp hết"], ["bento-card-danger", "Hết hạn"]].forEach(([id, key]) => {
    const card = document.getElementById(id);
    if (!card) return;
    card.addEventListener("click", () => openStatusDetailTab(key));
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openStatusDetailTab(key);
      }
    });
  });

  document.querySelectorAll(".status-pill-btn[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      analyticsStatusDetailFilter = btn.getAttribute("data-status") || "all";
      analyticsStatusDetailPage = 1;
      renderStatusDetailTable();
    });
  });
  on("status-detail-search-input", "input", (e) => { analyticsStatusDetailSearch = e.target.value.trim(); analyticsStatusDetailPage = 1; renderStatusDetailTable(); });
  on("status-detail-filter-domain", "change", (e) => { analyticsStatusDetailDomain = e.target.value; analyticsStatusDetailPage = 1; renderStatusDetailTable(); });
  on("status-detail-filter-specialist", "change", (e) => { analyticsStatusDetailSpecialist = e.target.value; analyticsStatusDetailPage = 1; renderStatusDetailTable(); });
  on("status-detail-reset-btn", "click", () => {
    analyticsStatusDetailFilter = "all";
    analyticsStatusDetailColL = "";
    analyticsStatusDetailSearch = "";
    analyticsStatusDetailDomain = "";
    analyticsStatusDetailSpecialist = "";
    analyticsStatusDetailPage = 1;
    document.getElementById("status-detail-search-input").value = "";
    document.getElementById("status-detail-filter-domain").value = "";
    const specEl = document.getElementById("status-detail-filter-specialist");
    if (specEl) specEl.value = "";
    renderStatusDetailTable();
  });
  on("status-detail-btn-prev", "click", () => { analyticsStatusDetailPage--; renderStatusDetailTable(); });
  on("status-detail-btn-next", "click", () => { analyticsStatusDetailPage++; renderStatusDetailTable(); });

  on("matrix-btn-view-count", "click", (e) => {
    analyticsMatrixViewMode = "count";
    document.querySelectorAll("#matrix-view-group .seg-btn").forEach((b) => b.classList.toggle("active", b === e.currentTarget));
    renderMatrixTable(getFilteredAnalyticsDossiers());
  });
  on("matrix-btn-view-percent", "click", (e) => {
    analyticsMatrixViewMode = "percent";
    document.querySelectorAll("#matrix-view-group .seg-btn").forEach((b) => b.classList.toggle("active", b === e.currentTarget));
    renderMatrixTable(getFilteredAnalyticsDossiers());
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (analyticsActiveSubtab === "charts" && document.getElementById("view-analytics").style.display !== "none") {
        renderCharts(getFilteredAnalyticsDossiers());
      }
    }, 200);
  });

  // Tab 4: Cài đặt
  on("settings-btn-select-all-sheets", "click", () => setAllCheckboxes("settings-sheets-container", "settings-sheet-count-badge", true));
  on("settings-btn-deselect-all-sheets", "click", () => setAllCheckboxes("settings-sheets-container", "settings-sheet-count-badge", false));
  on("settings-btn-select-default-sheet", "click", () => {
    const boxes = document.querySelectorAll("#settings-sheets-container input[type='checkbox']:not(:disabled)");
    let n = 0;
    boxes.forEach((cb) => {
      cb.checked = cb.value === HSMC.SHEET_NAME;
      if (cb.checked) n++;
    });
    updateCheckboxCountBadge("settings-sheet-count-badge", n, boxes.length);
  });
  on("settings-btn-select-all-fields", "click", () => {
    setAllCheckboxes("settings-fields-container", "settings-field-count-badge", true);
    recomputeAndApplyAlertFields(getSelectedCheckboxes("settings-fields-container"));
  });
  on("settings-btn-deselect-all-fields", "click", () => {
    setAllCheckboxes("settings-fields-container", "settings-field-count-badge", false);
    recomputeAndApplyAlertFields(getSelectedCheckboxes("settings-fields-container"));
  });
  on("settings-btn-default-fields", "click", () => {
    const defaults = Array.isArray(HSMC.DEFAULT_SELECTED_FIELDS) ? HSMC.DEFAULT_SELECTED_FIELDS : [];
    const boxes = document.querySelectorAll("#settings-fields-container input[type='checkbox']");
    let n = 0;
    boxes.forEach((cb) => {
      cb.checked = defaults.includes(cb.value);
      if (cb.checked) n++;
    });
    updateCheckboxCountBadge("settings-field-count-badge", n, boxes.length);
    recomputeAndApplyAlertFields(getSelectedCheckboxes("settings-fields-container"));
  });
  on("settings-fields-container", "change", () => {
    recomputeAndApplyAlertFields(getSelectedCheckboxes("settings-fields-container"));
  });
  on("settings-btn-goto-alerts-fields", "click", () => {
    switchTab("alerts");
    const panel = document.getElementById("alerts-fields-panel");
    if (panel) {
      panel.open = true;
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });
  on("settings-btn-select-all-statuses", "click", () => setAllCheckboxes("settings-statuses-container", "settings-status-count-badge", true));
  on("settings-btn-deselect-all-statuses", "click", () => setAllCheckboxes("settings-statuses-container", "settings-status-count-badge", false));
  on("settings-btn-select-default-statuses", "click", () => {
    const boxes = document.querySelectorAll("#settings-statuses-container input[type='checkbox']");
    let n = 0;
    boxes.forEach((cb) => {
      cb.checked = HSMC.isMonitoredStatusByDefault(cb.value);
      if (cb.checked) n++;
    });
    updateCheckboxCountBadge("settings-status-count-badge", n, boxes.length);
  });
  on("settings-btn-default-holidays", "click", () => {
    document.getElementById("settings-extra-holidays").value = HSMC.DEFAULT_EXTRA_HOLIDAYS;
    storageSet({ extraHolidays: HSMC.DEFAULT_EXTRA_HOLIDAYS });
    showToast("📅 Đã nạp lịch nghỉ lễ 2026 mặc định.", "info");
  });
  on("settings-btn-clear-holidays", "click", () => {
    const txt = document.getElementById("settings-extra-holidays");
    if (txt) txt.value = "";
    storageSet({ extraHolidays: "" });
    showToast("🧹 Đã xóa danh sách ngày điều chỉnh thủ công.", "info");
  });
  on("settings-btn-fetch-online-holidays", "click", () => {
    handleFetchOnlineHolidays(true);
  });

  // Ánh xạ cột & Quy trình từng bước
  on("btn-auto-detect-cols", "click", async () => {
    const btn = document.getElementById("btn-auto-detect-cols");
    if (btn) btn.disabled = true;
    try {
      if (!detectedSheetHeaders || !detectedSheetHeaders.length) {
        const url = document.getElementById("settings-sheet-url").value.trim();
        if (HSMC.isValidSheetUrl(url)) {
          try {
            const rows = HSMC.parseFullCSV(await fetchSheetCsvForUi(url));
            if (rows && rows[0]) detectedSheetHeaders = rows[0];
          } catch (e) {}
        }
      }
      if (detectedSheetHeaders && detectedSheetHeaders.length) {
        columnMapping = HSMC.detectColumnMapping(detectedSheetHeaders);
        columnMappingDirty = false;
        scannedSheetUrl = document.getElementById("settings-sheet-url").value.trim();
        renderColumnMappingForm(columnMapping, detectedSheetHeaders);
        stepDefinitions = HSMC.detectWorkflowSteps(detectedSheetHeaders, columnMapping);
        renderStepsTable(stepDefinitions, detectedSheetHeaders);
        showToast("🔍 Đã tự động nhận diện các cột và bước quy trình theo tiêu đề sheet!", "success");
      } else {
        showToast("Vui lòng bấm 'Quét Cấu trúc, Sheet & Trạng thái' trước để đọc tiêu đề cột từ Sheet.", "warning");
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  on("btn-reset-cols", "click", () => {
    columnMapping = Object.assign({}, HSMC.DEFAULT_COLUMN_MAPPING);
    columnMappingDirty = true;
    renderColumnMappingForm(columnMapping, detectedSheetHeaders);
    showToast("↺ Đã khôi phục vị trí các cột chuẩn A đến L.", "info");
  });

  on("settings-enable-step-tracking", "change", (e) => {
    enableStepTracking = e.target.checked;
    const panel = document.getElementById("step-tracking-panel");
    if (panel) panel.style.display = enableStepTracking ? "block" : "none";
  });

  on("btn-default-steps", "click", () => {
    stepDefinitions = HSMC.detectWorkflowSteps(detectedSheetHeaders, columnMapping);
    renderStepsTable(stepDefinitions, detectedSheetHeaders);
    showToast("↺ Đã nạp lại các bước quy trình phát hiện từ Sheet.", "info");
  });

  on("btn-add-step", "click", () => {
    const currentSteps = readStepsFromTable();
    if (currentSteps.length || document.querySelectorAll("#steps-tbody tr").length) {
      stepDefinitions = currentSteps;
    }
    stepDefinitions.push({
      id: "step_" + Date.now(),
      name: `Bước ${stepDefinitions.length + 1}`,
      dateCol: "",
      deadlineCol: ""
    });
    renderStepsTable(stepDefinitions, detectedSheetHeaders);
  });

  on("settings-sheet-url", "change", (e) => {
    const val = e.target.value.trim();
    if (val !== sheetUrl) columnMappingDirty = false;
    if (HSMC.isValidSheetUrl(val)) {
      try { localStorage.setItem("hoSoMotCua_savedSheetUrl", val); } catch (err) {}
      Storage.set({ sheetUrl: val, lastSheetUrl: val });
    }
  });

  on("settings-check-interval", "change", (e) => {
    const parsed = parseInt(e.target.value, 10);
    const val = !isNaN(parsed) && parsed >= 0 ? parsed : HSMC.DEFAULTS.checkInterval;
    checkIntervalMin = val;
    storageSet({ checkInterval: val });
  });

  on("settings-calc-method", "change", (e) => {
    storageSet({ calcMethod: e.target.value, ruleVersion: HSMC.CALC_VERSION });
    updateWarnRuleUnitHint();
  });

  on("settings-warn-percent-mid", "change", (e) => {
    storageSet({
      warnPercentMid: HSMC.readWarnPercent(e.target.value, HSMC.DEFAULTS.warnPercentMid),
      ruleVersion: HSMC.CALC_VERSION
    });
    setSettingsMessage('ℹ️ Đã ghi nhận ngưỡng % cảnh báo. Bấm "Lưu & áp dụng ngay" để tính lại danh sách cảnh báo.', "info");
  });

  on("settings-warn-percent-long", "change", (e) => {
    storageSet({
      warnPercentLong: HSMC.readWarnPercent(e.target.value, HSMC.DEFAULTS.warnPercentLong),
      ruleVersion: HSMC.CALC_VERSION
    });
    setSettingsMessage('ℹ️ Đã ghi nhận ngưỡng % cảnh báo. Bấm "Lưu & áp dụng ngay" để tính lại danh sách cảnh báo.', "info");
  });

  on("settings-extra-holidays", "change", (e) => {
    storageSet({ extraHolidays: e.target.value.trim() });
  });
  on("settings-assign-sheet", "change", (e) => {
    assignSheetNameConfig = e.target.value.trim();
    storageSet({ assignmentSheetName: assignSheetNameConfig });
  });
  on("settings-assign-code-col", "change", (e) => {
    const v = e.target.value.trim().toUpperCase() || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol;
    e.target.value = v;
    assignCodeColConfig = v;
    storageSet({ assignmentCodeCol: v });
  });
  on("settings-assign-person-col", "change", (e) => {
    const v = e.target.value.trim().toUpperCase() || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol;
    e.target.value = v;
    assignAssigneeColConfig = v;
    storageSet({ assignmentAssigneeCol: v });
  });
  on("settings-no-result-sheet", "change", (e) => {
    noResultSheetNameConfig = e.target.value.trim();
    storageSet({ noResultSheetName: noResultSheetNameConfig });
    updateNoResultStatusBadge(noResultMeta ? Object.assign({}, noResultMeta, { sheetName: noResultSheetNameConfig }) : { sheetName: noResultSheetNameConfig, found: false });
    renderNoResultTable();
  });
  on("settings-auto-sync-missing-codes", "change", (e) => {
    storageSet({ autoSyncMissingCodes: !!e.target.checked });
  });
  on("settings-btn-sync-missing-codes", "click", async () => {
    const url = (document.getElementById("settings-sheet-url").value || sheetUrl || "").trim();
    const assignTab = (document.getElementById("settings-assign-sheet").value || assignSheetNameConfig || HSMC.ASSIGNMENT_SHEET_NAME).trim();
    const codeCol = (document.getElementById("settings-assign-code-col").value || assignCodeColConfig || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol).trim().toUpperCase();
    const assigneeCol = (document.getElementById("settings-assign-person-col").value || assignAssigneeColConfig || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol).trim().toUpperCase();
    if (!HSMC.isValidSheetUrl(url)) {
      setSettingsOAuthMsg("❌ Vui lòng nhập đường link Google Sheet hợp lệ trước khi đồng bộ.", "error");
      return;
    }
    const st = refreshWebGoogleOAuthStatus();
    if (!st.signedIn || st.expired) {
      setSettingsOAuthMsg("🔒 Vui lòng bấm '🔐 Đăng nhập Google' trước khi đồng bộ mã hồ sơ.", "error");
      return;
    }
    if (!allDossiers || allDossiers.length === 0) {
      setSettingsOAuthMsg("⚠️ Chưa có dữ liệu hồ sơ từ Sheet \"Nhập DL\". Hãy làm mới dữ liệu trước.", "error");
      return;
    }
    const btn = document.getElementById("settings-btn-sync-missing-codes");
    if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang đồng bộ..."; }
    setSettingsOAuthMsg(`⏳ Đang đối chiếu mã hồ sơ thiếu giữa "Nhập DL" và "${assignTab}"...`, "info");
    try {
      const res = await HSMC.syncMissingCodesToAssignmentSheet({
        sheetUrl: url,
        assignSheetName: assignTab,
        codeCol,
        assigneeCol,
        dossiers: allDossiers
      }, callWebGoogleSheetsApi);
      if (res.addedCount > 0) {
        const msg = `✅ Đã thêm ${fmtNum(res.addedCount)} mã hồ sơ còn thiếu vào Sheet "${res.sheetTitle}" (Cột ${res.codeCol}, dòng ${res.startRow}–${res.endRow}).`;
        setSettingsOAuthMsg(msg, "success");
        showToast(msg, "success");
      } else {
        const msg = `ℹ️ Tất cả mã hồ sơ từ "Nhập DL" đều đã có trong Sheet "${res.sheetTitle}" (${fmtNum(res.existingCount)} mã).`;
        setSettingsOAuthMsg(msg, "info");
        showToast(msg, "info");
      }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      setSettingsOAuthMsg("❌ " + msg, "error");
      showToast(msg, "error");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "➕ Đồng bộ mã thiếu sang \"Phân công\""; }
    }
  });
  on("settings-google-client-id", "change", (e) => {
    googleOAuthClientId = e.target.value.trim();
    storageSet({ googleOAuthClientId });
    renderModalOAuthStrip();
  });
  on("settings-btn-copy-redirect", "click", async () => {
    const codeEl = document.getElementById("settings-oauth-redirect-uri");
    const uri = codeEl ? codeEl.textContent.trim() : "";
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      showToast("📋 Đã sao chép Redirect URI: " + uri, "success");
    } catch (e) {
      showToast("Hãy chọn và sao chép thủ công: " + uri, "info");
    }
  });
  on("settings-btn-google-signin", "click", () => startWebGoogleOAuthSignIn("settings"));
  on("settings-btn-google-logout", "click", () => logoutWebGoogleOAuth());
  on("settings-btn-google-test", "click", async () => {
    const url = (document.getElementById("settings-sheet-url").value || sheetUrl || "").trim();
    const assignTab = (document.getElementById("settings-assign-sheet").value || assignSheetNameConfig || HSMC.ASSIGNMENT_SHEET_NAME).trim();
    if (!HSMC.isValidSheetUrl(url)) {
      setSettingsOAuthMsg("❌ Vui lòng nhập đường link Google Sheet hợp lệ ở mục 1 trước.", "error");
      return;
    }
    const btn = document.getElementById("settings-btn-google-test");
    if (btn) btn.disabled = true;
    setSettingsOAuthMsg("⏳ Đang kiểm tra kết nối Google Sheets API v4...", "info");
    try {
      const info = await HSMC.checkAssignmentSheetAccess({ sheetUrl: url, assignSheetName: assignTab }, callWebGoogleSheetsApi);
      if (info.assignmentTabFound) {
        setSettingsOAuthMsg(`✅ Kết nối thành công (${info.email || "Google"})! Bảng tính "${info.spreadsheetTitle}" có tab "${info.assignmentTabTitle}" (${fmtNum(info.rowCount)} dòng).`, "success");
      } else {
        setSettingsOAuthMsg(`⚠️ Đọc được bảng tính "${info.spreadsheetTitle}" nhưng chưa thấy tab "${assignTab}".`, "error");
      }
    } catch (err) {
      setSettingsOAuthMsg("❌ " + (err && err.message ? err.message : err), "error");
      if (err && err.status === 401) refreshWebGoogleOAuthStatus();
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  on("settings-fetch-meta-btn", "click", async () => {
    const url = document.getElementById("settings-sheet-url").value.trim();
    if (!HSMC.isValidSheetUrl(url)) {
      setSettingsMessage("❌ Link Google Sheet không hợp lệ (phải bắt đầu bằng https://docs.google.com/spreadsheets/d/...).", "error");
      return;
    }
    const btn = document.getElementById("settings-fetch-meta-btn");
    const origBtnLabel = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "⏳ Đang quét..."; }
    setSettingsMessage("⏳ Đang quét danh sách Sheet, Cấu trúc cột, Trạng thái, Phân công & Chưa KQ...", "info");
    try {
      const isSameUrl = !!scannedSheetUrl ? url === scannedSheetUrl : url === sheetUrl;

      // 1. Quét danh sách các Sheet trong bảng tính (gồm cả tab ẩn và gid chuẩn từ /edit)
      let scannedSheets = [];
      let scanWarnings = [];
      try {
        scannedSheets = await HSMC.fetchSheetNames(url, webFetchText);
      } catch (e) {
        console.warn("Không quét được sheet names tự động:", e);
      }
      if (!scannedSheets || scannedSheets.length === 0) {
        if (scannedSheets && scannedSheets.permissionDenied) {
          scanWarnings.push("không có quyền đọc danh sách tab (kiểm tra chia sẻ công khai)");
        } else {
          scanWarnings.push("không tự quét được danh sách tab");
        }
      }

      const assignSheetInput = document.getElementById("settings-assign-sheet");
      const assignSheetName = assignSheetInput ? assignSheetInput.value.trim() : HSMC.ASSIGNMENT_SHEET_NAME;
      const nrSheetInput = document.getElementById("settings-no-result-sheet");
      const nrTabName = nrSheetInput ? nrSheetInput.value.trim() : (noResultSheetNameConfig || HSMC.NO_RESULT_SHEET_NAME);
      const customInput = document.getElementById("settings-custom-sheets");
      const manualSheets = customInput ? customInput.value.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean) : [];
      const scannedList = Array.isArray(scannedSheets) ? scannedSheets : [];
      const baseDefaultSheet = (scannedList.length === 0 || scannedList.some((s) => s.toLowerCase() === HSMC.SHEET_NAME.toLowerCase()))
        ? [HSMC.SHEET_NAME]
        : [];
      const combinedSheets = Array.from(new Set(baseDefaultSheet.concat(scannedList).concat(manualSheets)))
        .filter((s) => s && !HSMC.isAssignmentSheetName(s, assignSheetName) && (!nrTabName || !HSMC.isNoResultSheetName(s, nrTabName)));
      availableSheets = combinedSheets;

      const prevSelectedSheets = isSameUrl ? getSelectedCheckboxes("settings-sheets-container") : [];
      const manualIncluded = manualSheets.filter((s) => combinedSheets.includes(s));
      let activeSheets = prevSelectedSheets.length > 0
        ? Array.from(new Set(prevSelectedSheets.filter((s) => combinedSheets.includes(s)).concat(manualIncluded)))
        : [];
      if (activeSheets.length === 0) {
        if (combinedSheets.includes(HSMC.SHEET_NAME)) activeSheets = [HSMC.SHEET_NAME];
        else if (combinedSheets.length > 0) activeSheets = [combinedSheets[0]];
        else activeSheets = [HSMC.SHEET_NAME];
      }
      selectedSheets = activeSheets;
      const scannedHiddenSheets = Array.isArray(scannedSheets.hiddenSheets) ? scannedSheets.hiddenSheets : [];

      renderSheetsChecklist(combinedSheets, selectedSheets, {
        hiddenSheets: scannedHiddenSheets,
        allScannedSheets: scannedList,
        assignSheetName,
        noResultSheetName: nrTabName
      });

      // 2. Tải CSV từ các sheet được chọn để trích xuất metadata
      const sheetsData = await HSMC.fetchMultipleSheetsCSV(url, selectedSheets, webFetchText);
      if (!sheetsData || sheetsData.length === 0) throw new Error("Không thể đọc dữ liệu từ các trang tính đã chọn.");
      if (Array.isArray(sheetsData.errors) && sheetsData.errors.length > 0) {
        scanWarnings.push(`lỗi tải ${sheetsData.errors.length} sheet (${sheetsData.errors.join("; ")})`);
      }
      if (Array.isArray(sheetsData.emptySheets) && sheetsData.emptySheets.length > 0) {
        scanWarnings.push(`không có dữ liệu ở ${sheetsData.emptySheets.join(", ")}`);
      }

      // 2b. Kiểm tra Sheet Phân công nếu có
      let scannedAssignMsg = "";
      let scannedAssignMeta = lastAssignmentMeta;
      if (assignSheetName) {
        try {
          const assignData = await HSMC.fetchAssignmentSheetCSV(url, assignSheetName, webFetchText);
          if (assignData && assignData.rows && assignData.rows.length > 0) {
            const assignCodeEl = document.getElementById("settings-assign-code-col");
            const assignPersonEl = document.getElementById("settings-assign-person-col");
            const parsedAssign = HSMC.parseAssignmentMap(assignData.rows, {
              codeCol: assignCodeEl ? assignCodeEl.value.trim() : "B",
              assigneeCol: assignPersonEl ? assignPersonEl.value.trim() : "C"
            });
            scannedAssignMeta = {
              sheetName: assignData.sheetName,
              found: true,
              uniqueCodes: parsedAssign.uniqueCodes,
              matchedDossiers: parsedAssign.uniqueCodes,
              specialistCount: parsedAssign.specialists.length,
              detectedCols: parsedAssign.detectedCols
            };
            lastAssignmentMeta = scannedAssignMeta;
            updateAssignmentStatusBadge(scannedAssignMeta);
            scannedAssignMsg = ` · Phân công "${assignData.sheetName}": ${fmtNum(parsedAssign.uniqueCodes)} mã / ${fmtNum(parsedAssign.specialists.length)} CV`;
          } else {
            scannedAssignMeta = { sheetName: assignSheetName, found: false, uniqueCodes: 0, matchedDossiers: 0, specialistCount: 0 };
            lastAssignmentMeta = scannedAssignMeta;
            updateAssignmentStatusBadge(scannedAssignMeta);
            scanWarnings.push(`không tìm thấy tab "${assignSheetName}"`);
          }
        } catch (e) {
          scannedAssignMeta = { sheetName: assignSheetName, found: false, uniqueCodes: 0, matchedDossiers: 0, specialistCount: 0 };
          lastAssignmentMeta = scannedAssignMeta;
          updateAssignmentStatusBadge(scannedAssignMeta);
          scanWarnings.push(`không đọc được tab "${assignSheetName}"`);
        }
      } else {
        scannedAssignMeta = { sheetName: "", found: false, uniqueCodes: 0, matchedDossiers: 0, specialistCount: 0 };
        lastAssignmentMeta = scannedAssignMeta;
        updateAssignmentStatusBadge(scannedAssignMeta);
      }

      // 2c. Kiểm tra Sheet "Chưa KQ" nếu có
      let scannedNrMsg = "";
      let scannedNrMeta = noResultMeta;
      if (nrTabName) {
        try {
          const nrData = await HSMC.fetchNoResultSheetCSV(url, nrTabName, webFetchText);
          if (nrData && nrData.found) {
            const rawCount = Array.isArray(nrData.rows) && nrData.rows.length > 1
              ? nrData.rows.slice(1).filter((r) => Array.isArray(r) && r.some((c) => String(c || "").trim())).length
              : 0;
            scannedNrMeta = {
              sheetName: nrData.sheetName,
              found: true,
              totalRaw: rawCount,
              matchedSpecialists: 0
            };
            noResultMeta = scannedNrMeta;
            updateNoResultStatusBadge(scannedNrMeta);
            scannedNrMsg = ` · "${nrData.sheetName}": ${fmtNum(rawCount)} dòng`;
          } else {
            scannedNrMeta = { sheetName: nrTabName, found: false, totalRaw: 0, matchedSpecialists: 0 };
            noResultMeta = scannedNrMeta;
            updateNoResultStatusBadge(scannedNrMeta);
            scanWarnings.push(`không tìm thấy tab "${nrTabName}"`);
          }
        } catch (e) {
          scannedNrMeta = { sheetName: nrTabName, found: false, totalRaw: 0, matchedSpecialists: 0 };
          noResultMeta = scannedNrMeta;
          updateNoResultStatusBadge(scannedNrMeta);
          scanWarnings.push(`không đọc được tab "${nrTabName}"`);
        }
      } else {
        scannedNrMeta = { sheetName: "", found: false, totalRaw: 0, matchedSpecialists: 0 };
        noResultMeta = scannedNrMeta;
        updateNoResultStatusBadge(scannedNrMeta);
      }

      const keepCustomMapping = columnMappingDirty && isSameUrl && columnMapping && Object.keys(columnMapping).length > 0
        ? columnMapping
        : undefined;
      const meta = HSMC.extractMultiSheetMetadata(sheetsData, keepCustomMapping);
      detectedSheetHeaders = meta.headers || ((sheetsData[0] && sheetsData[0].rows && sheetsData[0].rows[0]) || []);
      if (!meta.fields.length && !meta.statuses.length) {
        throw new Error(`Không tìm thấy dữ liệu ở Cột Lĩnh vực hoặc Trạng thái trong (${selectedSheets.join(", ")}). Hãy kiểm tra đúng trang tính dữ liệu hồ sơ.`);
      }

      columnMapping = meta.mapping;
      if (!keepCustomMapping) columnMappingDirty = false;
      scannedSheetUrl = url;
      stepDefinitions = meta.detectedSteps;

      const prevFields = isSameUrl ? getSelectedCheckboxes("settings-fields-container") : [];
      const prevStatuses = isSameUrl ? getSelectedCheckboxes("settings-statuses-container") : [];
      const keepF = prevFields.filter((f) => meta.fields.includes(f));
      const defaultFieldsMatch = Array.isArray(HSMC.DEFAULT_SELECTED_FIELDS)
        ? meta.fields.filter((f) => HSMC.DEFAULT_SELECTED_FIELDS.includes(f))
        : [];
      const nextFields = keepF.length ? keepF : (defaultFieldsMatch.length ? defaultFieldsMatch : meta.fields);
      const keepS = prevStatuses.filter((s) => meta.statuses.includes(s));
      const nextStatuses = keepS.length ? keepS : meta.defaultActiveStatuses;

      renderCheckboxList("settings-fields-container", meta.fields, nextFields, "field");
      renderCheckboxList("settings-statuses-container", meta.statuses, nextStatuses, "status");

      renderColumnMappingForm(columnMapping, detectedSheetHeaders);
      renderStepsTable(stepDefinitions, detectedSheetHeaders);

      renderSheetsChecklist(combinedSheets, selectedSheets, {
        hiddenSheets: scannedHiddenSheets,
        allScannedSheets: scannedList,
        assignSheetName,
        noResultSheetName: nrTabName,
        assignFound: !!(scannedAssignMeta && scannedAssignMeta.found),
        noResultFound: !!(scannedNrMeta && scannedNrMeta.found)
      });

      await storageSet({
        sheetUrl: url,
        lastSheetUrl: url,
        availableSheets: combinedSheets,
        allScannedSheets: scannedList,
        hiddenSheets: scannedHiddenSheets,
        selectedSheets: selectedSheets,
        availableFields: meta.fields,
        availableStatuses: meta.statuses,
        sheetHeaders: detectedSheetHeaders,
        columnMapping: columnMapping,
        stepDefinitions: stepDefinitions,
        assignmentMeta: scannedAssignMeta || null,
        noResultMeta: scannedNrMeta || null
      });
      const hiddenCount = scannedHiddenSheets.filter((s) => combinedSheets.includes(s)).length;
      const hiddenHint = hiddenCount > 0 ? `, ${hiddenCount} ẩn` : "";
      const specialNames = [];
      if (scannedAssignMeta && scannedAssignMeta.found) specialNames.push(scannedAssignMeta.sheetName || assignSheetName);
      if (scannedNrMeta && scannedNrMeta.found) specialNames.push(scannedNrMeta.sheetName || nrTabName);
      const totalTabs = combinedSheets.length + specialNames.length;
      const specialHint = specialNames.length > 0 ? ` · ${specialNames.length} tách riêng: ${specialNames.join(", ")}` : "";
      const warnSuffix = scanWarnings.length > 0 ? ` · ⚠️ Lưu ý: ${scanWarnings.join("; ")}` : "";
      setSettingsMessage(
        `✅ Quét đủ ${totalTabs} tab (${combinedSheets.length} hồ sơ${hiddenHint}${specialHint}), ${meta.fields.length} lĩnh vực (tab Cảnh báo), ${meta.statuses.length} trạng thái (${meta.defaultActiveStatuses.length} đang xử lý — tab Quy tắc), ${fmtNum(meta.totalRows)} dòng${scannedAssignMsg}${scannedNrMsg}${warnSuffix}. Bấm "Lưu & áp dụng ngay" để áp dụng.`,
        scanWarnings.length > 0 ? "info" : "success"
      );
    } catch (err) {
      setSettingsMessage(`❌ Lỗi quét dữ liệu: ${err.message}`, "error");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = origBtnLabel || "🔄 Quét Cấu trúc, Sheet & Trạng thái"; }
    }
  });

  on("settings-save-btn", "click", async () => {
    const url = document.getElementById("settings-sheet-url").value.trim();
    if (!HSMC.isValidSheetUrl(url)) {
      setSettingsMessage("❌ Link Google Sheet không hợp lệ. Link đúng có dạng https://docs.google.com/spreadsheets/d/.../edit", "error");
      return;
    }
    const holidaysText = document.getElementById("settings-extra-holidays").value.trim();

    const newMapping = {};
    document.querySelectorAll(".col-mapping-select").forEach((sel) => {
      const field = sel.dataset.field;
      if (field) newMapping[field] = sel.value;
    });
    const isNewUrl = url !== sheetUrl;
    const needsFreshDetect = isNewUrl && !columnMappingDirty && scannedSheetUrl !== url;
    let savedMapping = null;
    if (needsFreshDetect) {
      savedMapping = null;
    } else if (Object.keys(newMapping).length > 0) {
      columnMapping = newMapping;
      savedMapping = newMapping;
    } else if (detectedSheetHeaders && detectedSheetHeaders.length > 0) {
      columnMapping = HSMC.detectColumnMapping(detectedSheetHeaders);
      savedMapping = columnMapping;
    }

    const assignSheetEl = document.getElementById("settings-assign-sheet");
    const assignCodeEl = document.getElementById("settings-assign-code-col");
    const assignPersonEl = document.getElementById("settings-assign-person-col");
    const assignSheetVal = assignSheetEl ? assignSheetEl.value.trim() : HSMC.ASSIGNMENT_SHEET_NAME;
    const assignCodeVal = (assignCodeEl && assignCodeEl.value.trim().toUpperCase()) || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol;
    const assignPersonVal = (assignPersonEl && assignPersonEl.value.trim().toUpperCase()) || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol;

    const nrSheetEl = document.getElementById("settings-no-result-sheet");
    const nrSheetVal = nrSheetEl ? nrSheetEl.value.trim() : HSMC.NO_RESULT_SHEET_NAME;
    const autoSyncEl = document.getElementById("settings-auto-sync-missing-codes");
    const autoSyncVal = autoSyncEl ? !!autoSyncEl.checked : true;

    // Thu thập danh sách Sheet (tự động loại Sheet Phân công và Chưa KQ để không quét nhầm làm hồ sơ chính)
    const customInput = document.getElementById("settings-custom-sheets");
    const manualSheets = customInput ? customInput.value.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean) : [];
    let chosenSheets = getSelectedCheckboxes("settings-sheets-container");
    if (manualSheets.length > 0) {
      chosenSheets = Array.from(new Set(chosenSheets.concat(manualSheets)));
    }
    chosenSheets = chosenSheets.filter((s) => s && !HSMC.isAssignmentSheetName(s, assignSheetVal) && (!nrSheetVal || !HSMC.isNoResultSheetName(s, nrSheetVal)));
    if (chosenSheets.length === 0) chosenSheets = [HSMC.SHEET_NAME];
    selectedSheets = chosenSheets;

    const isStepTrackingEnabled = document.getElementById("settings-enable-step-tracking").checked;
    const newSteps = readStepsFromTable().filter((s) => s.name);
    enableStepTracking = isStepTrackingEnabled;
    stepDefinitions = newSteps.length ? newSteps : HSMC.detectWorkflowSteps(detectedSheetHeaders, columnMapping);

    const parsedInterval = parseInt(document.getElementById("settings-check-interval").value, 10);
    const intervalVal = !isNaN(parsedInterval) && parsedInterval >= 0 ? parsedInterval : HSMC.DEFAULTS.checkInterval;

    const payload = {
      sheetUrl: url,
      lastSheetUrl: url,
      warnPercentMid: HSMC.readWarnPercent(document.getElementById("settings-warn-percent-mid").value, HSMC.DEFAULTS.warnPercentMid),
      warnPercentLong: HSMC.readWarnPercent(document.getElementById("settings-warn-percent-long").value, HSMC.DEFAULTS.warnPercentLong),
      ruleVersion: HSMC.CALC_VERSION,
      calcMethod: document.getElementById("settings-calc-method").value,
      checkInterval: intervalVal,
      selectedSheets: selectedSheets,
      customSheets: customInput ? customInput.value.trim() : "",
      selectedFields: getSelectedCheckboxes("settings-fields-container"),
      selectedStatuses: getSelectedCheckboxes("settings-statuses-container"),
      extraHolidays: holidaysText,
      autoHolidays: autoHolidays,
      autoHolidaysSource: autoHolidaysSource,
      columnMapping: savedMapping,
      enableStepTracking: enableStepTracking,
      stepDefinitions: stepDefinitions,
      sheetHeaders: needsFreshDetect ? [] : detectedSheetHeaders,
      noResultSheetName: nrSheetVal,
      autoSyncMissingCodes: autoSyncVal,
      assignmentSheetName: assignSheetVal,
      assignmentCodeCol: assignCodeVal,
      assignmentAssigneeCol: assignPersonVal,
      googleOAuthClientId: (document.getElementById("settings-google-client-id") ? document.getElementById("settings-google-client-id").value.trim() : googleOAuthClientId)
    };
    noResultSheetNameConfig = nrSheetVal;
    assignSheetNameConfig = assignSheetVal;
    assignCodeColConfig = assignCodeVal;
    assignAssigneeColConfig = assignPersonVal;
    googleOAuthClientId = payload.googleOAuthClientId;
    try { localStorage.setItem("hoSoMotCua_savedSheetUrl", url); } catch (err) {}

    const btn = document.getElementById("settings-save-btn");
    btn.disabled = true;
    setSettingsMessage("⏳ Đang lưu cấu hình và cập nhật dữ liệu...", "info");
    try {
      await storageSet(payload);
      checkIntervalMin = payload.checkInterval;
      sheetUrl = url;
      columnMappingDirty = false;
      if (isNewUrl) {
        analyticsDateUserModified = false;
        analyticsDateFrom = "";
        analyticsDateTo = "";
      }
      const res = await refreshNow({ notify: false });
      if (res && res.success) {
        setSettingsMessage(`✅ Đã lưu! Phát hiện ${fmtNum(res.count)} hồ sơ cần cảnh báo trên tổng ${fmtNum(res.total)} hồ sơ.`, "success");
      } else {
        setSettingsMessage(`⚠️ Đã lưu cấu hình nhưng chưa tải được dữ liệu: ${(res && res.error) || "lỗi không xác định"}`, "error");
      }
    } catch (err) {
      setSettingsMessage(`❌ Lỗi khi lưu cấu hình: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });

  on("settings-test-btn", "click", async () => {
    const url = document.getElementById("settings-sheet-url").value.trim();
    if (!HSMC.isValidSheetUrl(url)) {
      setSettingsMessage("❌ Link Google Sheet không hợp lệ.", "error");
      return;
    }
    const btn = document.getElementById("settings-test-btn");
    if (btn) btn.disabled = true;
    setSettingsMessage("⏳ Đang kiểm tra kết nối tới Google Sheets...", "info");
    try {
      const rows = HSMC.parseFullCSV(await fetchSheetCsvForUi(url));
      setSettingsMessage(`✅ Kết nối thành công! Đọc được ${fmtNum(Math.max(0, rows.length - 1))} dòng dữ liệu, ${rows[0] ? rows[0].length : 0} cột.`, "success");
    } catch (err) {
      setSettingsMessage(`❌ Lỗi kết nối: ${err.message}`, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Sự kiện chỉnh sửa chuyên viên trực tiếp trong Modal Chi tiết
  const modalContentEl = document.getElementById("modal-content");
  if (modalContentEl) {
    modalContentEl.addEventListener("click", (e) => {
      if (e.target.closest("#modal-btn-edit-specialist")) {
        const editor = document.getElementById("modal-specialist-editor");
        if (!editor) return;
        const willOpen = editor.style.display === "none";
        editor.style.display = willOpen ? "block" : "none";
        if (willOpen) {
          setModalSpecialistMsg("", "");
          refreshWebGoogleOAuthStatus();
          syncModalSpecialistEditorControls();
          const inp = document.getElementById("modal-specialist-input");
          if (inp) { inp.focus(); inp.select(); }
        }
        return;
      }
      const chip = e.target.closest("#modal-specialist-chips .specialist-chip");
      if (chip) {
        const inp = document.getElementById("modal-specialist-input");
        if (inp) {
          inp.value = chip.dataset.specialist || "";
          syncModalSpecialistEditorControls();
          inp.focus();
        }
        return;
      }
      if (e.target.closest("#modal-btn-clear-specialist")) {
        const inp = document.getElementById("modal-specialist-input");
        if (inp) {
          inp.value = "";
          syncModalSpecialistEditorControls();
          setModalSpecialistMsg("ℹ️ Đã xóa trắng ô nhập. Bấm '💾 Xóa trắng trên Sheet' để cập nhật lên Google Sheet.", "info");
        }
        return;
      }
      if (e.target.closest("#modal-btn-cancel-specialist")) {
        const editor = document.getElementById("modal-specialist-editor");
        if (editor) editor.style.display = "none";
        return;
      }
      if (e.target.closest("#modal-btn-save-specialist")) {
        handleSaveModalSpecialist();
        return;
      }
      if (e.target.closest("#modal-btn-oauth-signin")) {
        startWebGoogleOAuthSignIn("modal");
        return;
      }
      if (e.target.closest("#modal-btn-goto-oauth-settings")) {
        closeModal("detail-modal");
        switchTab("settings");
        setTimeout(() => {
          const card = document.getElementById("settings-google-oauth-card");
          if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
          const inp = document.getElementById("settings-google-client-id");
          if (inp) inp.focus();
        }, 120);
      }
    });
    modalContentEl.addEventListener("input", (e) => {
      if (e.target && e.target.id === "modal-specialist-input") syncModalSpecialistEditorControls();
    });
    modalContentEl.addEventListener("keydown", (e) => {
      if (e.target && e.target.id === "modal-specialist-input" && e.key === "Enter") {
        e.preventDefault();
        handleSaveModalSpecialist();
      }
    });
  }
  // Modal cảnh báo thiếu chuyên viên trước khi xuất Excel
  const exportMissingHost = document.getElementById("export-missing-content");
  if (exportMissingHost) {
    exportMissingHost.addEventListener("click", (e) => {
      const btn = e.target.closest(".btn-fill-missing-spec");
      if (!btn || !btn.dataset.code) return;
      returnToExportMissingAfterDetail = true;
      const backBtn = document.getElementById("btn-back-to-export-missing");
      if (backBtn) backBtn.style.display = "inline-flex";
      closeModal("export-missing-specialist-modal");
      openDetailModal(btn.dataset.code, true);
    });
  }
  on("btn-back-to-export-missing", "click", () => {
    closeModal("detail-modal");
  });
  on("btn-export-proceed-anyway", "click", () => {
    const fn = pendingExportAction;
    pendingExportAction = null;
    pendingExportMissingList = null;
    returnToExportMissingAfterDetail = false;
    closeModal("export-missing-specialist-modal");
    if (typeof fn === "function") fn();
  });

  refreshWebGoogleOAuthStatus();

  // Drawer (Cài đặt & Hướng dẫn)
  document.querySelectorAll("[data-close-drawer]").forEach((b) => {
    b.addEventListener("click", () => closeDrawer(b.getAttribute("data-close-drawer")));
  });
  ["view-settings", "view-guide"].forEach((id) => {
    const d = document.getElementById(id);
    if (d) d.addEventListener("click", (e) => {
      if (e.target.id === id) closeDrawer(id);
    });
  });
  document.querySelectorAll(".settings-subtab-btn[data-settings-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchSettingsSubtab(btn.getAttribute("data-settings-tab")));
  });
  on("analytics-empty-btn-refresh", "click", async () => {
    const res = await refreshNow({ notify: false });
    if (res && res.success) showToast(`Đã cập nhật: ${fmtNum(res.total)} hồ sơ, ${fmtNum(res.count)} cần cảnh báo.`, "success");
    else if (res && res.error) showToast("Lỗi tải dữ liệu: " + res.error, "error");
  });

  // Modal
  document.querySelectorAll("[data-close-modal]").forEach((b) => b.addEventListener("click", () => closeModal(b.getAttribute("data-close-modal"))));
  const detailModal = document.getElementById("detail-modal");
  const exportMissingModal = document.getElementById("export-missing-specialist-modal");
  ["detail-modal", "export-missing-specialist-modal"].forEach((id) => {
    const m = document.getElementById(id);
    if (m) m.addEventListener("click", (e) => {
      if (e.target.id === id) closeModal(id);
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const isVisible = (el) => !!el && window.getComputedStyle(el).display !== "none";
      const editor = document.getElementById("modal-specialist-editor");
      if (isVisible(detailModal) && isVisible(editor)) {
        editor.style.display = "none";
        return;
      }
      if (isVisible(detailModal)) {
        closeModal("detail-modal");
        return;
      }
      if (isVisible(exportMissingModal)) {
        closeModal("export-missing-specialist-modal");
        return;
      }
      const settingsDrawer = document.getElementById("view-settings");
      if (isVisible(settingsDrawer)) {
        closeDrawer("view-settings");
        return;
      }
      const guideDrawer = document.getElementById("view-guide");
      if (isVisible(guideDrawer)) {
        closeDrawer("view-guide");
      }
    }
  });

  // Thanh công cụ
  on("btn-open-sheet", "click", () => {
    if (HSMC.isValidSheetUrl(sheetUrl)) window.open(sheetUrl, "_blank", "noopener");
    else switchTab("settings");
  });
  on("btn-refresh", "click", async () => {
    const res = await refreshNow({ notify: false });
    if (res && res.success) showToast(`Đã cập nhật: ${fmtNum(res.total)} hồ sơ, ${fmtNum(res.count)} cần cảnh báo.`, "success");
    else if (res && res.error) showToast("Lỗi tải dữ liệu: " + res.error, "error");
  });

  // Tính năng Web: PWA & Web Notifications
  updateWebNotificationButton();
  on("btn-web-notify-toggle", "click", async () => {
    if (!("Notification" in window)) {
      showToast("Trình duyệt này không hỗ trợ thông báo Web.", "error");
      return;
    }
    if (Notification.permission === "granted") {
      showToast("Thông báo đẩy đã được bật sẵn trên trình duyệt này.", "info");
      return;
    }
    const permission = await Notification.requestPermission();
    updateWebNotificationButton();
    if (permission === "granted") {
      showToast("🔔 Đã bật thông báo! Ứng dụng sẽ nhắc khi có hồ sơ đến hạn.", "success");
      sendWebNotification("Hồ Sơ Một Cửa", "Hệ thống thông báo đẩy đã sẵn sàng hoạt động!");
    } else {
      showToast("Bạn đã từ chối nhận thông báo trên trình duyệt.", "error");
    }
  });

  on("btn-pwa-install", "click", triggerPwaInstall);

  // Tính năng Web: Xuất & Nhập cấu hình JSON
  on("btn-export-config", "click", () => {
    const data = Storage._readAll();
    const rule = HSMC.resolveRuleConfig(data);
    const configOnly = {
      sheetUrl: data.sheetUrl || "",
      checkInterval: data.checkInterval ?? HSMC.DEFAULTS.checkInterval,
      calcMethod: rule.calcMethod,
      warnPercentMid: rule.warnPercentMid,
      warnPercentLong: rule.warnPercentLong,
      ruleVersion: HSMC.CALC_VERSION,
      availableSheets: Array.isArray(data.availableSheets) ? data.availableSheets : [],
      selectedSheets: Array.isArray(data.selectedSheets) ? data.selectedSheets : [HSMC.SHEET_NAME],
      customSheets: typeof data.customSheets === "string" ? data.customSheets : "",
      extraHolidays: data.extraHolidays === undefined ? HSMC.DEFAULT_EXTRA_HOLIDAYS : data.extraHolidays,
      autoHolidays: Array.isArray(data.autoHolidays) ? data.autoHolidays : [],
      autoHolidaysSource: data.autoHolidaysSource || "",
      selectedFields: Array.isArray(data.selectedFields) ? data.selectedFields : [],
      selectedStatuses: Array.isArray(data.selectedStatuses) ? data.selectedStatuses : [],
      columnMapping: data.columnMapping || null,
      enableStepTracking: !!data.enableStepTracking,
      stepDefinitions: Array.isArray(data.stepDefinitions) ? data.stepDefinitions : [],
      sheetHeaders: Array.isArray(data.sheetHeaders) ? data.sheetHeaders : [],
      noResultSheetName: data.noResultSheetName === undefined ? HSMC.NO_RESULT_SHEET_NAME : data.noResultSheetName,
      autoSyncMissingCodes: data.autoSyncMissingCodes !== false,
      assignmentSheetName: data.assignmentSheetName === undefined ? HSMC.ASSIGNMENT_SHEET_NAME : data.assignmentSheetName,
      assignmentCodeCol: data.assignmentCodeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.codeCol,
      assignmentAssigneeCol: data.assignmentAssigneeCol || HSMC.DEFAULT_ASSIGNMENT_CONFIG.assigneeCol,
      exportedAt: new Date().toISOString()
    };
    const blob = new Blob([JSON.stringify(configOnly, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Cau_Hinh_Ho_So_Mot_Cua_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast("Đã xuất tệp cấu hình JSON thành công!", "success");
  });

  on("input-import-config", "change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const json = JSON.parse(evt.target.result);
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          throw new Error("Dữ liệu tệp không hợp lệ");
        }
        const safeConfig = {};
        if (typeof json.sheetUrl === "string") {
          const cleanUrl = json.sheetUrl.trim();
          if (cleanUrl && !HSMC.isValidSheetUrl(cleanUrl)) {
            throw new Error("Đường link Google Sheet trong tệp không hợp lệ");
          }
          safeConfig.sheetUrl = cleanUrl;
          safeConfig.lastSheetUrl = cleanUrl;
        }
        if (json.checkInterval !== undefined) {
          const ci = parseInt(json.checkInterval, 10);
          if (!isNaN(ci) && ci >= 0) safeConfig.checkInterval = ci;
        }
        const importedRule = HSMC.resolveRuleConfig(json);
        safeConfig.calcMethod = importedRule.calcMethod;
        safeConfig.warnPercentMid = importedRule.warnPercentMid;
        safeConfig.warnPercentLong = importedRule.warnPercentLong;
        safeConfig.ruleVersion = HSMC.CALC_VERSION;
        if (Array.isArray(json.availableSheets)) safeConfig.availableSheets = json.availableSheets.map(String);
        if (Array.isArray(json.selectedSheets)) safeConfig.selectedSheets = json.selectedSheets.map(String);
        if (typeof json.customSheets === "string") safeConfig.customSheets = json.customSheets;
        if (typeof json.extraHolidays === "string") safeConfig.extraHolidays = json.extraHolidays;
        if (Array.isArray(json.autoHolidays)) safeConfig.autoHolidays = json.autoHolidays;
        if (typeof json.autoHolidaysSource === "string") safeConfig.autoHolidaysSource = json.autoHolidaysSource;
        if (Array.isArray(json.selectedFields)) safeConfig.selectedFields = json.selectedFields.map(String);
        if (Array.isArray(json.selectedStatuses)) safeConfig.selectedStatuses = json.selectedStatuses.map(String);
        if (json.columnMapping && typeof json.columnMapping === "object" && !Array.isArray(json.columnMapping)) {
          safeConfig.columnMapping = json.columnMapping;
        }
        if (typeof json.enableStepTracking === "boolean") safeConfig.enableStepTracking = json.enableStepTracking;
        if (Array.isArray(json.stepDefinitions)) safeConfig.stepDefinitions = json.stepDefinitions;
        if (Array.isArray(json.sheetHeaders)) safeConfig.sheetHeaders = json.sheetHeaders.map(String);
        if (typeof json.noResultSheetName === "string") safeConfig.noResultSheetName = json.noResultSheetName.trim();
        if (typeof json.autoSyncMissingCodes === "boolean") safeConfig.autoSyncMissingCodes = json.autoSyncMissingCodes;
        if (typeof json.assignmentSheetName === "string") safeConfig.assignmentSheetName = json.assignmentSheetName.trim();
        if (typeof json.assignmentCodeCol === "string" && json.assignmentCodeCol.trim()) safeConfig.assignmentCodeCol = json.assignmentCodeCol.trim().toUpperCase();
        if (typeof json.assignmentAssigneeCol === "string" && json.assignmentAssigneeCol.trim()) safeConfig.assignmentAssigneeCol = json.assignmentAssigneeCol.trim().toUpperCase();

        await storageSet(safeConfig);
        loadSettingsIntoForm();
        showToast("✅ Đã nạp cấu hình thành công! Đang đồng bộ dữ liệu...", "success");
        refreshNow({ notify: false });
      } catch (err) {
        showToast("❌ Không thể nạp cấu hình: " + err.message, "error");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });
});

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPwaPrompt = e;
  const btn = document.getElementById("btn-pwa-install");
  if (btn) btn.style.display = "inline-flex";
});

window.addEventListener("appinstalled", () => {
  deferredPwaPrompt = null;
  const btn = document.getElementById("btn-pwa-install");
  if (btn) btn.style.display = "none";
  showToast("🎉 Cảm ơn bạn đã cài đặt ứng dụng Hồ Sơ Một Cửa!", "success");
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    const showUpdateBanner = () => {
      const b = document.getElementById("banner-sw-update");
      if (b) b.style.display = "flex";
    };
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("/sw.js").then((reg) => {
      reg.addEventListener("updatefound", () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener("statechange", () => {
          if (nextWorker.state === "installed" && navigator.serviceWorker.controller) {
            showUpdateBanner();
          }
        });
      });
    }).catch((err) => {
      console.log("[PWA] Service worker registration note:", err);
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController) showUpdateBanner();
    });
  });
}
