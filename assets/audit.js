"use strict";
/* Audit platform layer: configuration, roles, baseline discrepancy,
   accuracy KPIs, barcode/QR decoding, spreadsheet import.
   Local pilot configuration only: metadata in localStorage, no images.
   Central accounts and database are a later phase. */
(function () {
  const LS_CONFIG = "dcia_platform_config";
  const LS_ROLE = "dcia_role";
  const TYPE_COLORS = {
    "Server": "#5b8def", "Network switch": "#0f9d63", "Router": "#8315f9",
    "Firewall": "#d64545", "Optical transport shelf": "#0e7c86",
    "Patch panel": "#e8a13a", "Storage array": "#3a6ea5",
    "KVM console": "#7a7f8c", "PDU": "#c2185b", "UPS": "#6a1b9a",
    "Rectifier": "#8d6e63", "Battery string": "#558b2f",
    "Rack cabinet": "#9aa3b2", "Blanking panel": "#cfd6e4",
    "Cable manager": "#b08968", "Cable tray": "#a1887f",
    "HVAC unit": "#26a6c9", "Power distribution panel": "#ad1457",
    "Empty rack space": "#eef1f7",
  };
  const DEFAULT_HEIGHTS = { "Server": 2, "Storage array": 2, "UPS": 3,
    "Battery string": 3, "Rectifier": 3 };
  const ROLES = {
    Admin: { capture: true, review: true, configure: true, export: true, baseline: true },
    Auditor: { capture: true, review: false, configure: false, export: true, baseline: false },
    Reviewer: { capture: false, review: true, configure: false, export: true, baseline: true },
    Viewer: { capture: false, review: false, configure: false, export: false, baseline: false },
  };

  function defaultConfig(types) {
    const catalogue = {};
    for (const t of types) {
      catalogue[t] = {
        category: ["Rack cabinet", "Blanking panel", "Cable manager",
          "Cable tray", "HVAC unit", "Power distribution panel",
          "Empty rack space"].includes(t) ? "passive" : "active",
        default_height_u: DEFAULT_HEIGHTS[t] || 1,
        color: TYPE_COLORS[t] || "#7a7f8c",
      };
    }
    return {
      catalogue,
      labelling: {
        device_id_prefix: "DEV-",
        asset_tag_pattern: "",
        room_pattern: "",
        rack_pattern: "",
      },
    };
  }
  function loadConfig(types) {
    let cfg = defaultConfig(types);
    try {
      const saved = JSON.parse(localStorage.getItem(LS_CONFIG) || "null");
      if (saved) {
        cfg.catalogue = { ...cfg.catalogue, ...(saved.catalogue || {}) };
        cfg.labelling = { ...cfg.labelling, ...(saved.labelling || {}) };
      }
    } catch (_) { /* keep defaults */ }
    return cfg;
  }
  function saveConfig(cfg) {
    try { localStorage.setItem(LS_CONFIG, JSON.stringify(cfg)); } catch (_) {}
  }
  function loadRole() {
    const r = localStorage.getItem(LS_ROLE);
    return ROLES[r] ? r : "Admin";
  }
  function saveRole(r) { try { localStorage.setItem(LS_ROLE, r); } catch (_) {} }
  function can(role, action) { return Boolean(ROLES[role]?.[action]); }

  /* ---------- spreadsheet / CSV import ---------- */
  function parseCsv(text) {
    const rows = [];
    let row = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
        } else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); cell = "";
        if (row.some((v) => String(v).trim() !== "")) rows.push(row);
        row = [];
      } else cell += c;
    }
    row.push(cell);
    if (row.some((v) => String(v).trim() !== "")) rows.push(row);
    return rows;
  }

  async function inflate(bytes, method) {
    if (method === 0) return bytes;
    if (method !== 8 || typeof DecompressionStream === "undefined") {
      throw new Error("Compressed spreadsheet not supported in this browser.");
    }
    const stream = new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function unzip(arrayBuffer) {
    const data = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    let eocd = -1;
    for (let i = data.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("Not a valid .xlsx file.");
    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const files = {};
    const dec = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localOffset = view.getUint32(offset + 42, true);
      const name = dec.decode(data.slice(offset + 46, offset + 46 + nameLen));
      const lNameLen = view.getUint16(localOffset + 26, true);
      const lExtraLen = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + lNameLen + lExtraLen;
      files[name] = await inflate(data.slice(start, start + compSize), method);
      offset += 46 + nameLen + extraLen + commentLen;
    }
    return files;
  }
  function xmlText(bytes) { return new TextDecoder().decode(bytes); }
  function parseSheetXml(xml, shared) {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const rows = [];
    for (const rowEl of doc.getElementsByTagName("row")) {
      const row = [];
      for (const c of rowEl.getElementsByTagName("c")) {
        const ref = c.getAttribute("r") || "";
        const colLetters = (ref.match(/^[A-Z]+/) || [""])[0];
        let col = 0;
        for (const ch of colLetters) col = col * 26 + (ch.charCodeAt(0) - 64);
        col -= 1;
        const type = c.getAttribute("t");
        let value = "";
        if (type === "inlineStr") {
          value = [...c.getElementsByTagName("t")]
            .map((t) => t.textContent).join("");
        } else {
          const v = c.getElementsByTagName("v")[0];
          value = v ? v.textContent : "";
          if (type === "s" && shared) value = shared[Number(value)] || "";
        }
        if (col >= 0) row[col] = value;
      }
      rows.push(row.map((v) => v ?? ""));
    }
    return rows;
  }
  async function parseXlsx(arrayBuffer) {
    const files = await unzip(arrayBuffer);
    let shared = null;
    if (files["xl/sharedStrings.xml"]) {
      const doc = new DOMParser().parseFromString(
        xmlText(files["xl/sharedStrings.xml"]), "text/xml");
      shared = [...doc.getElementsByTagName("si")].map((si) =>
        [...si.getElementsByTagName("t")].map((t) => t.textContent).join(""));
    }
    // Prefer a Devices sheet when present; otherwise first sheet.
    let sheetPath = null;
    if (files["xl/workbook.xml"] && files["xl/_rels/workbook.xml.rels"]) {
      const wb = new DOMParser().parseFromString(
        xmlText(files["xl/workbook.xml"]), "text/xml");
      const rels = new DOMParser().parseFromString(
        xmlText(files["xl/_rels/workbook.xml.rels"]), "text/xml");
      const relMap = {};
      for (const rel of rels.getElementsByTagName("Relationship")) {
        relMap[rel.getAttribute("Id")] = rel.getAttribute("Target");
      }
      const sheets = [...wb.getElementsByTagName("sheet")];
      const pick = sheets.find((s) =>
        (s.getAttribute("name") || "").toLowerCase() === "devices") || sheets[0];
      if (pick) {
        const rid = pick.getAttribute("r:id") ||
          pick.getAttributeNS(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
            "id");
        let target = relMap[rid] || "";
        if (target && !target.startsWith("xl/")) target = "xl/" + target.replace(/^\//, "");
        if (files[target]) sheetPath = target;
      }
    }
    if (!sheetPath) {
      sheetPath = Object.keys(files).find((k) =>
        /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
    }
    if (!sheetPath) throw new Error("No worksheet found in file.");
    return parseSheetXml(xmlText(files[sheetPath]), shared);
  }

  const HEADER_ALIASES = {
    room: ["room"], rack: ["rack", "rack id", "cabinet"],
    record: ["record"], face: ["face", "view"],
    device_id: ["device id", "device_id", "id"],
    start_u: ["start u", "u position", "u", "position"],
    height_u: ["height u", "u height", "height"],
    device_type: ["device type", "equipment type", "type", "class"],
    vendor: ["vendor", "manufacturer", "make"], model: ["model"],
    serial: ["serial", "serial number", "serial no"],
    asset_tag: ["asset tag", "asset_tag", "asset"],
    hostname: ["hostname", "host name", "name"],
  };
  function rowsToRecords(rows) {
    if (!rows.length) return [];
    const headers = rows[0].map((h) => String(h || "").trim().toLowerCase());
    const colFor = {};
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      const idx = headers.findIndex((h) => aliases.includes(h));
      if (idx >= 0) colFor[key] = idx;
    }
    return rows.slice(1)
      .filter((r) => r.some((v) => String(v ?? "").trim() !== ""))
      .map((r) => {
        const rec = {};
        for (const key of Object.keys(HEADER_ALIASES)) {
          rec[key] = colFor[key] !== undefined
            ? String(r[colFor[key]] ?? "").trim() : "";
        }
        rec.start_u = rec.start_u === "" ? "" : Number(rec.start_u);
        rec.height_u = rec.height_u === "" ? "" : Number(rec.height_u);
        return rec;
      });
  }
  async function importTableFile(file) {
    const name = (file.name || "").toLowerCase();
    if (name.endsWith(".csv") || file.type === "text/csv") {
      return rowsToRecords(parseCsv(await file.text()));
    }
    return rowsToRecords(await parseXlsx(await file.arrayBuffer()));
  }

  /* ---------- matching, discrepancies, accuracy ---------- */
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  function matchRecords(audit, reference) {
    // audit/reference: device records (deviceRecord shape / imported shape).
    const usedRef = new Set();
    const pairs = [];
    const keyFns = [
      (r) => norm(r.serial) ? "serial:" + norm(r.serial) : "",
      (r) => norm(r.asset_tag) ? "asset:" + norm(r.asset_tag) : "",
      (r) => norm(r.hostname) ? "host:" + norm(r.hostname) : "",
      (r) => [norm(r.room), norm(r.rack), r.start_u, norm(r.device_type)]
        .join("|"),
    ];
    for (const a of audit) {
      let found = -1, via = "";
      for (const [ki, keyFn] of keyFns.entries()) {
        const key = keyFn(a);
        if (!key || key === "|||") continue;
        found = reference.findIndex((r, i) =>
          !usedRef.has(i) && keyFn(r) === key);
        if (found >= 0) {
          via = ["serial", "asset tag", "hostname", "room+rack+U+type"][ki];
          break;
        }
      }
      if (found >= 0) {
        usedRef.add(found);
        pairs.push({ audit: a, reference: reference[found], via });
      } else {
        pairs.push({ audit: a, reference: null, via: "" });
      }
    }
    const missing = reference.filter((_, i) => !usedRef.has(i));
    return { pairs, missing };
  }
  const COMPARE_FIELDS = [
    ["device_type", "Device type"], ["vendor", "Vendor"],
    ["model", "Model"], ["serial", "Serial"],
  ];
  function discrepancies(audit, baseline) {
    const { pairs, missing } = matchRecords(audit, baseline);
    const rows = [];
    let matched = 0;
    const push = (category, a, b, detail) => rows.push({
      category,
      room: (a || b).room || "", rack: (a || b).rack || "",
      device_type: (a || b).device_type || "",
      serial: (a || b).serial || "", asset_tag: (a || b).asset_tag || "",
      hostname: (a || b).hostname || "",
      audit_u: a ? a.start_u : "", baseline_u: b ? b.start_u : "",
      detail,
    });
    for (const { audit: a, reference: b } of pairs) {
      if (!b) {
        push("Extra in audit", a, null,
          "Found in audit, not in baseline.");
        continue;
      }
      let clean = true;
      if (norm(a.room) !== norm(b.room) || norm(a.rack) !== norm(b.rack) ||
          String(a.start_u) !== String(b.start_u)) {
        clean = false;
        push("Moved", a, b,
          `Baseline ${b.room || "-"} / ${b.rack || "-"} U${b.start_u ?? "-"}; ` +
          `audit ${a.room || "-"} / ${a.rack || "-"} U${a.start_u ?? "-"}.`);
      }
      for (const [key, label] of COMPARE_FIELDS) {
        if (norm(a[key]) !== norm(b[key])) {
          clean = false;
          push("Field mismatch", a, b,
            `${label}: baseline "${b[key] || ""}", audit "${a[key] || ""}".`);
        }
      }
      if (clean) matched++;
    }
    for (const b of missing) {
      push("Missing in audit", null, b,
        "In baseline, not found in audit.");
    }
    const counts = { matched, missing: missing.length,
      extra: rows.filter((r) => r.category === "Extra in audit").length,
      moved: rows.filter((r) => r.category === "Moved").length,
      mismatch: rows.filter((r) => r.category === "Field mismatch").length };
    return { rows, counts };
  }
  function accuracy(audit, manual) {
    const { pairs } = matchRecords(audit, manual);
    const matchedPairs = pairs.filter((p) => p.reference);
    const fields = [
      ["start_u", "U position"], ["device_type", "Type"],
      ["vendor", "Vendor"], ["model", "Model"], ["serial", "Serial"],
    ];
    const perField = fields.map(([key, label]) => {
      let compared = 0, correct = 0;
      for (const { audit: a, reference: b } of matchedPairs) {
        if (String(b[key] ?? "").trim() === "") continue;
        compared++;
        if (key === "start_u"
            ? Number(a[key]) === Number(b[key])
            : norm(a[key]) === norm(b[key])) correct++;
      }
      return { field: label, compared, correct,
        accuracy_percent: compared
          ? Math.round(correct / compared * 1000) / 10 : "" };
    });
    const compared = perField.reduce((n, f) => n + f.compared, 0);
    const correct = perField.reduce((n, f) => n + f.correct, 0);
    return {
      sample_size: matchedPairs.length,
      audit_items: audit.length, manual_items: manual.length,
      per_field: perField,
      overall_percent: compared
        ? Math.round(correct / compared * 1000) / 10 : "",
    };
  }

  /* ---------- barcode / QR ---------- */
  async function decodeBarcode(dataUrl) {
    if (typeof BarcodeDetector === "undefined") {
      return { ok: false, reason: "Barcode scanning is not supported in this browser. Enter the serial or asset tag manually." };
    }
    try {
      const formats = await BarcodeDetector.getSupportedFormats();
      const wanted = ["qr_code", "code_128", "code_39", "ean_13", "ean_8",
        "upc_a", "upc_e", "data_matrix", "pdf417", "aztec"]
        .filter((f) => formats.includes(f));
      const detector = new BarcodeDetector({ formats: wanted });
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve; img.onerror = reject; img.src = dataUrl;
      });
      const bitmap = await createImageBitmap(img);
      const codes = await detector.detect(bitmap);
      if (!codes.length) return { ok: false, reason: "No barcode or QR code found in the image." };
      return { ok: true, value: codes[0].rawValue, format: codes[0].format };
    } catch (err) {
      return { ok: false, reason: "Barcode decode failed: " + (err.message || err) };
    }
  }

  window.Audit = {
    TYPE_COLORS, ROLES, defaultConfig, loadConfig, saveConfig,
    loadRole, saveRole, can, parseCsv, parseXlsx, rowsToRecords,
    importTableFile, matchRecords, discrepancies, accuracy, decodeBarcode,
  };
})();
