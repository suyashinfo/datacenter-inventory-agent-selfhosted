"use strict";
/* Data Centre Inventory Agent - static web UI.
   Default engine: self-hosted YOLO11n ONNX model running in this browser
   (assets/selfhosted.js), no API key and no server. Optional engine:
   Roboflow workflow, where the visitor's API key lives only in this
   browser's localStorage and is sent only to Roboflow. */

const CFG = window.DCIA_CONFIG || {};
const LS = {
  engine: "dcia_engine",
  key: "dcia_roboflow_api_key",
  workspace: "dcia_workspace",
  workflow: "dcia_workflow_id",
  inventory: "dcia_inventory",
};

const state = {
  engine: "selfhosted",
  captures: [],   // {id, name, dataUrl, width, height, tags, status, detections, annotatedUrl}
  inventory: [],  // accumulated asset rows
  taxonomy: null, // {byKey: Map}
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const MAX_BULK_FILES = 100; // files accepted in one selection/drop

/* ---------------- taxonomy ---------------- */
// Fallback if taxonomy.json cannot be fetched (e.g. opened via file://).
const FALLBACK_TAXONOMY = {
  "Server": "active", "Network switch": "active", "Router": "active",
  "Firewall": "active", "Optical transport shelf": "active",
  "Patch panel": "active", "Storage array": "active", "KVM console": "active",
  "PDU": "active", "UPS": "active", "Rectifier": "active",
  "Battery string": "active", "Rack cabinet": "passive",
  "Blanking panel": "passive", "Cable manager": "passive",
  "Cable tray": "passive", "HVAC unit": "passive",
  "Power distribution panel": "passive", "Empty rack space": "passive",
  "Blanking/empty U space": "passive",
};
const RACK_MOUNTED = new Set([
  "Server", "Network switch", "Router", "Firewall", "Optical transport shelf",
  "Patch panel", "Storage array", "KVM console", "PDU", "Rectifier",
  "Blanking panel", "Cable manager", "Empty rack space",
  "Blanking/empty U space",
]);

async function loadTaxonomy() {
  const byKey = new Map();
  try {
    const res = await fetch("taxonomy.json");
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    for (const entry of data.classes) {
      byKey.set(entry.name.toLowerCase(), entry);
      for (const alias of entry.aliases || []) byKey.set(alias.toLowerCase(), entry);
    }
  } catch (_) {
    for (const [name, category] of Object.entries(FALLBACK_TAXONOMY)) {
      byKey.set(name.toLowerCase(), {
        name, category, rack_mounted: RACK_MOUNTED.has(name),
      });
    }
  }
  state.taxonomy = byKey;
}

function lookupClass(raw) {
  const entry = state.taxonomy?.get(String(raw || "").trim().toLowerCase());
  return entry || { name: String(raw || "Unknown"), category: "unknown", rack_mounted: false };
}

/* ---------------- settings ---------------- */
function loadSettings() {
  $("api-key").value = localStorage.getItem(LS.key) || "";
  $("workspace").value = localStorage.getItem(LS.workspace) || CFG.workspace || "";
  $("workflow-id").value = localStorage.getItem(LS.workflow) || CFG.workflowId || "";
  $("rack-total-u").value = CFG.rackTotalU || 42;
  $("review-threshold").value = CFG.reviewThreshold ?? 0.5;
  $("frame-interval").value = CFG.videoFrameIntervalSeconds || 2;
  setEngine(localStorage.getItem(LS.engine) || CFG.engine || "selfhosted", false);
}

function saveSettings() {
  localStorage.setItem(LS.key, $("api-key").value.trim());
  localStorage.setItem(LS.workspace, $("workspace").value.trim());
  localStorage.setItem(LS.workflow, $("workflow-id").value.trim());
  setStatus("settings-status", "Settings saved.", "ok");
}

function setStatus(id, message, kind = "") {
  const el = $(id);
  el.textContent = message;
  el.className = "status " + kind;
}

/* ---------------- detection engine ---------------- */
function setEngine(engine, persist = true) {
  state.engine = engine === "roboflow" ? "roboflow" : "selfhosted";
  if (persist) {
    localStorage.setItem(LS.engine, state.engine);
    /* CSP is fixed at page load (see index.html). The Roboflow engine and
       phone/CCTV signalling need external connections; self-hosted mode
       forbids them. Switching therefore reloads with the matching CSP. */
    const wantExternal = state.engine === "roboflow" ? "1" : "0";
    if (localStorage.getItem("dcia_external_features") !== wantExternal) {
      localStorage.setItem("dcia_external_features", wantExternal);
      location.reload();
      return;
    }
  }
  document.querySelectorAll("[data-engine]").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.engine === state.engine));
  $("engine-selfhosted").classList.toggle("hidden", state.engine !== "selfhosted");
  $("engine-roboflow").classList.toggle("hidden", state.engine !== "roboflow");
  if (state.engine === "selfhosted") {
    $("connect-hint").textContent =
      "Detection model included with the application.";
    $("engine-name").textContent = "Built-in model";
    $("engine-meta").textContent = "10 classes";
    $("engine-badge").textContent = "Built-in model";
    $("sidebar-note").textContent = "Model included with the application.";
  } else {
    $("connect-hint").textContent =
      "Enter the Roboflow workspace and workflow details.";
    $("engine-name").textContent = "Data Center Inventory Pro";
    $("engine-meta").textContent = "17 classes \u00b7 label text";
    $("engine-badge").textContent = "Roboflow workflow";
    $("sidebar-note").textContent = "Workflow: Data Center Inventory Pro";
  }
}

async function loadSelfHostedModel() {
  const btn = $("load-model");
  const barWrap = $("model-progress");
  const bar = $("model-progress-bar");
  btn.disabled = true;
  barWrap.classList.remove("hidden");
  try {
    await SelfHosted.ensureLoaded((frac, label) => {
      bar.style.width = Math.round(frac * 100) + "%";
      setStatus("model-status", label, frac >= 1 ? "ok" : "");
    });
  } catch (err) {
    setStatus("model-status", "Model failed to load: " + (err.message || err), "error");
    btn.disabled = false;
  }
}

/* ---------------- geometry (mirrors the Python package) ---------------- */
function bounds(d) {
  return [d.x - d.width / 2, d.y - d.height / 2, d.x + d.width / 2, d.y + d.height / 2];
}
function iou(a, b) {
  const [al, at, ar, ab] = bounds(a);
  const [bl, bt, br, bb] = bounds(b);
  const iw = Math.max(0, Math.min(ar, br) - Math.max(al, bl));
  const ih = Math.max(0, Math.min(ab, bb) - Math.max(at, bt));
  const inter = iw * ih;
  if (!inter) return 0;
  const union = (ar - al) * (ab - at) + (br - bl) * (bb - bt) - inter;
  return union > 0 ? inter / union : 0;
}
function dedupe(detections, threshold = 0.5) {
  const ordered = [...detections].sort(
    (a, b) => (b.confidence || 0) - (a.confidence || 0));
  const kept = [];
  for (const det of ordered) {
    if (!kept.some((k) => k.class === det.class && iou(k, det) >= threshold)) {
      kept.push(det);
    }
  }
  return kept;
}
function estimateU(det, imageHeight, rackBox, totalU) {
  let rackTop = 0, rackBottom = imageHeight;
  if (rackBox) [, rackTop, , rackBottom] = bounds(rackBox);
  const rackHeight = Math.max(1, rackBottom - rackTop);
  const [, top, , bottom] = bounds(det);
  const uHeight = Math.max(1, Math.round((bottom - top) / rackHeight * totalU));
  const uPos = Math.min(totalU, Math.max(1,
    Math.round((rackBottom - bottom) / rackHeight * totalU) + 1));
  return { uPos, uHeight };
}

/* ---------------- captures ---------------- */
function currentTags() {
  return {
    site: $("tag-site").value.trim(),
    room: $("tag-room").value.trim(),
    row: $("tag-row").value.trim(),
    rack: $("tag-rack").value.trim(),
    view: $("tag-view").value,
    vendor: $("tag-vendor").value.trim(),
    model: $("tag-model").value.trim(),
    asset_tag: $("tag-asset-tag").value.trim(),
    hostname: $("tag-hostname").value.trim(),
    room_area: parseFloat($("tag-room-area").value) || "",
    rack_height: parseInt($("rack-total-u").value, 10) || 42,
  };
}

let captureSeq = 0;
function addCapture(name, dataUrl, width, height, opts = {}) {
  const capture = {
    id: ++captureSeq, name, dataUrl, width, height,
    tags: currentTags(), status: "queued", detections: [], annotatedUrl: null,
  };
  state.captures.push(capture);
  if (opts.render !== false) renderCaptures();
  const runBtn = document.getElementById("run-all");
  if (runBtn) runBtn.disabled = state.captures.length === 0;
  return capture;
}

function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve({
        dataUrl: reader.result, width: img.naturalWidth, height: img.naturalHeight,
      });
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function extractVideoFrames(file) {
  const interval = Math.max(0.5, parseFloat($("frame-interval").value) || 2);
  const maxFrames = CFG.videoMaxFrames || 30;
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error("Could not read video " + file.name));
  });
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext("2d");
  const frames = [];
  for (let t = 0; t < video.duration && frames.length < maxFrames; t += interval) {
    await new Promise((resolve) => {
      video.onseeked = resolve;
      video.currentTime = Math.min(t, Math.max(0, video.duration - 0.05));
    });
    ctx.drawImage(video, 0, 0);
    frames.push({
      name: `${file.name.replace(/\.[^.]+$/, "")}_frame_${String(frames.length).padStart(3, "0")}.jpg`,
      dataUrl: canvas.toDataURL("image/jpeg", 0.9),
      width: canvas.width, height: canvas.height,
    });
  }
  URL.revokeObjectURL(url);
  return frames;
}

async function handleFiles(fileList) {
  const selected = [...fileList];
  if (!selected.length) return;
  const files = selected.slice(0, MAX_BULK_FILES);
  let added = 0, skipped = selected.length - files.length, failed = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    setStatus("run-status",
      `Loading file ${i + 1} of ${files.length}: ${file.name}`);
    try {
      if (file.type.startsWith("video/")) {
        for (const frame of await extractVideoFrames(file)) {
          if (added >= MAX_BULK_FILES) { skipped++; continue; }
          addCapture(frame.name, frame.dataUrl, frame.width, frame.height,
            { render: false });
          added++;
        }
      } else if (file.type.startsWith("image/")) {
        const img = await readImageFile(file);
        addCapture(file.name, img.dataUrl, img.width, img.height,
          { render: false });
        added++;
      } else {
        skipped++;
      }
    } catch (_) {
      failed++; // one unreadable file must not stop the batch
    }
  }
  renderCaptures();
  const notes = [];
  if (skipped) notes.push(`${plural(skipped, "file")} skipped`);
  if (failed) notes.push(`${plural(failed, "file")} could not be read`);
  setStatus("run-status",
    `${plural(state.captures.length, "capture")} queued.` +
    (notes.length ? ` (${notes.join("; ")}.)` : ""),
    failed ? "error" : "ok");
  $("run-all").disabled = state.captures.length === 0;
}

function captureCardHtml(cap) {
  const boxes = (!cap.annotatedUrl && cap.detections.length)
    ? cap.detections.map((d) => {
        const [l, t, r, b] = bounds(d);
        const style = `left:${l / cap.width * 100}%;top:${t / cap.height * 100}%;` +
          `width:${(r - l) / cap.width * 100}%;height:${(b - t) / cap.height * 100}%`;
        return `<div class="box" style="${style}"><span>${esc(d.class)}</span></div>`;
      }).join("")
    : "";
  const stateText = {
    queued: "Queued", running: "Processing...",
    done: `Complete: ${plural(cap.detections.length, "item")}`,
    error: "Error: " + (cap.error || "request failed"),
  }[cap.status];
  return `<div class="capture" data-capture-id="${cap.id}">
    <div class="thumb-wrap">
      <img class="thumb" loading="lazy" decoding="async" src="${cap.annotatedUrl || cap.dataUrl}" alt="${esc(cap.name)}">
      ${boxes}
    </div>
    <div class="meta">
      <div><strong>${esc(cap.name)}</strong></div>
      <div class="tags">${esc([cap.tags.site, cap.tags.room, cap.tags.row,
        cap.tags.rack, cap.tags.view].filter(Boolean).join(" / ") || "untagged")}</div>
      <div class="state ${cap.status}">${esc(stateText)}</div>
      ${cap.labelsText ? `<div class="tags">Label text: ${esc(cap.labelsText.slice(0, 120))}</div>` : ""}
    </div>
  </div>`;
}

function renderCaptures() {
  $("capture-list").innerHTML = state.captures.map(captureCardHtml).join("");
  $("run-all").disabled = state.captures.length === 0;
}

/* Update one card in place so a 100-capture run does not re-render
   (and re-decode) every thumbnail after each capture. */
function updateCaptureCard(cap) {
  const el = document.querySelector(`[data-capture-id="${cap.id}"]`);
  if (el) el.outerHTML = captureCardHtml(cap);
  else renderCaptures();
}

/* ---------------- workflow run ---------------- */
function normaliseOutputs(payload) {
  if (payload && Array.isArray(payload.outputs) && payload.outputs.length) {
    return payload.outputs[0];
  }
  if (payload && payload.outputs && typeof payload.outputs === "object") {
    return payload.outputs;
  }
  return payload || {};
}

async function runWorkflow(capture) {
  const apiKey = $("api-key").value.trim();
  const workspace = $("workspace").value.trim() || CFG.workspace;
  const workflowId = $("workflow-id").value.trim() || CFG.workflowId;
  if (!apiKey) throw new Error("Enter a Roboflow API key in step 1.");
  const endpoint = `${CFG.apiBase || "https://serverless.roboflow.com"}` +
    `/${workspace}/workflows/${workflowId}`;
  const base64 = capture.dataUrl.split(",")[1];
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ inputs: { image: { type: "base64", value: base64 } } }),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`Roboflow HTTP ${res.status}: ${detail}`);
  }
  const outputs = normaliseOutputs(await res.json());
  if (outputs.detection_error) {
    throw new Error("Workflow detection_error: " + outputs.detection_error);
  }
  return outputs;
}

function addDetectionsToInventory(capture, detections, opts = {}) {
  const totalU = parseInt($("rack-total-u").value, 10) || 42;
  const threshold = parseFloat($("review-threshold").value);
  const reviewThreshold = Number.isNaN(threshold) ? 0.5 : threshold;
  const rackBox = detections.find(
    (d) => lookupClass(d.class).name === "Rack cabinet") || null;

  for (const det of detections) {
    const entry = lookupClass(det.class);
    let uPos = null, uHeight = null;
    if (entry.rack_mounted && capture.height) {
      ({ uPos, uHeight } = estimateU(det, capture.height, rackBox, totalU));
    }
    const row = {
      site: capture.tags.site, room: capture.tags.room, row: capture.tags.row,
      rack: capture.tags.rack, view: capture.tags.view,
      class: entry.name, category: entry.category,
      confidence: det.confidence ?? null,
      u_position: uPos, u_height: uHeight,
      vendor: capture.tags.vendor || "", model: capture.tags.model || "",
      asset_tag: capture.tags.asset_tag || "",
      hostname: capture.tags.hostname || "",
      room_area: capture.tags.room_area ?? "",
      rack_height: capture.tags.rack_height || totalU,
      serial: det.serial || "",
      label_text: det.label_text || det.ocr_text || det.text || "",
      capture_id: capture.id || "",
      capture_label_text: capture.labelsText || "",
      serial_text: det.serial || det.label_text || det.ocr_text || det.text || "",
      bbox_x: det.x, bbox_y: det.y, bbox_width: det.width, bbox_height: det.height,
      source_image: capture.name,
      review_status: (det.confidence == null || det.confidence < reviewThreshold)
        ? "needs_review" : "pending",
      captured_at: new Date().toISOString(),
    };
    // Cross-capture de-duplication: same rack/view/class/U slot already
    // inventoried -> keep only the higher-confidence record.
    const dupeIdx = state.inventory.findIndex((r) =>
      r.rack && r.rack === row.rack && r.view === row.view &&
      r.class === row.class && r.u_position !== null &&
      r.u_position === row.u_position);
    if (dupeIdx >= 0) {
      if ((row.confidence || 0) > (state.inventory[dupeIdx].confidence || 0)) {
        state.inventory[dupeIdx] = row;
      }
      continue;
    }
    state.inventory.push(row);
  }
  persistInventory();
  if (opts.render !== false) renderInventory();
}

async function runSelfHosted(capture) {
  const detections = await SelfHosted.detect(capture.dataUrl, (frac, label) => {
    setStatus("model-status", label, frac >= 1 ? "ok" : "");
    const bar = $("model-progress-bar");
    if (bar) { $("model-progress").classList.remove("hidden"); bar.style.width = Math.round(frac * 100) + "%"; }
  });
  const ocrText = await SelfHosted.ocr(capture.dataUrl);
  // Only surface OCR that looks like real label text, not noise.
  const alnum = (ocrText.match(/[A-Za-z0-9]/g) || []).length;
  capture.labelsText = (ocrText.length >= 4 && alnum / ocrText.length > 0.55)
    ? ocrText.replace(/\s+/g, " ") : "";
  return { inventory_items: detections, labels_text: capture.labelsText };
}

async function runAll() {
  saveSettings();
  if (state.engine === "roboflow" && !$("api-key").value.trim()) {
    setStatus("run-status", "Enter a Roboflow API key in step 1, then run inventory.", "error");
    document.getElementById("settings-card").scrollIntoView({ behavior: "smooth" });
    return;
  }
  $("run-all").disabled = true;
  const total = state.captures.length;
  let done = 0, failed = 0;
  for (let i = 0; i < total; i++) {
    const capture = state.captures[i];
    if (capture.status === "done") { done++; continue; }
    capture.status = "running";
    updateCaptureCard(capture);
    setStatus("run-status",
      `Processing capture ${i + 1} of ${total}: ${capture.name}`);
    try {
      const outputs = state.engine === "selfhosted"
        ? await runSelfHosted(capture)
        : await runWorkflow(capture);
      const items = outputs.inventory_items || [];
      const rawDetections = Array.isArray(items) ? items : (items.predictions || []);
      const detections = dedupe(rawDetections);
      capture.detections = detections;
      if (typeof outputs.labels_text === "string" && outputs.labels_text) {
        capture.labelsText = outputs.labels_text;
      }
      const out = outputs.output_image;
      const outValue = typeof out === "string" ? out : out?.value;
      if (outValue) {
        capture.annotatedUrl = outValue.startsWith("data:")
          ? outValue : "data:image/jpeg;base64," + outValue;
      }
      capture.status = "done";
      addDetectionsToInventory(capture, detections, { render: false });
      done++;
    } catch (err) {
      capture.status = "error";
      capture.error = String(err.message || err);
      failed++; // continue with the rest of the batch
    }
    updateCaptureCard(capture);
    if ((i + 1) % 10 === 0) renderInventory();
  }
  renderInventory();
  $("run-all").disabled = false;
  setStatus("run-status",
    `Complete: ${plural(done, "capture")} processed` +
    (failed ? `, ${failed} failed` : "") + ".",
    failed ? "error" : "ok");
}

/* ---------------- inventory table / export ---------------- */
function persistInventory() {
  try { localStorage.setItem(LS.inventory, JSON.stringify(state.inventory)); }
  catch (_) { /* storage full: inventory still lives in memory */ }
}
function restoreInventory() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS.inventory) || "[]");
    if (Array.isArray(saved)) state.inventory = saved;
  } catch (_) { state.inventory = []; }
}

function renderInventory() {
  const filter = $("filter-review").value;
  const rows = state.inventory.filter((r) =>
    !filter || r.review_status === filter || r.category === filter);
  $("inventory-table").querySelector("tbody").innerHTML = rows.map((r) => {
    const idx = state.inventory.indexOf(r);
    const conf = r.confidence == null ? "?" : Number(r.confidence).toFixed(2);
    const statusPill = r.review_status === "needs_review"
      ? '<span class="pill review">needs review</span>'
      : r.review_status === "confirmed"
        ? '<span class="pill confirmed">confirmed</span>'
        : '<span class="pill pending">pending</span>';
    return `<tr class="${r.review_status === "needs_review" ? "needs-review" : ""}">
      <td>${esc(r.site)}</td><td>${esc(r.room)}</td><td>${esc(r.row)}</td>
      <td>${esc(r.rack)}</td><td>${esc(r.view)}</td>
      <td><strong>${esc(r.class)}</strong></td>
      <td><span class="pill ${esc(r.category)}">${esc(r.category)}</span></td>
      <td>${r.u_position ? "U" + r.u_position : "-"}</td>
      <td>${conf}</td><td>${statusPill}</td><td>${esc(r.source_image)}</td>
      <td>
        ${r.review_status !== "confirmed"
          ? `<button class="btn btn-small" data-confirm="${idx}">Confirm</button>` : ""}
        <button class="btn btn-small btn-ghost" data-remove="${idx}">Remove</button>
      </td></tr>`;
  }).join("");
  $("empty-state").style.display = state.inventory.length ? "none" : "block";

  const byClass = {};
  let review = 0;
  for (const r of state.inventory) {
    byClass[r.class] = (byClass[r.class] || 0) + 1;
    if (r.review_status === "needs_review") review++;
  }
  const chips = [`<span class="chip"><strong>${state.inventory.length}</strong> items</span>`];
  if (review) chips.push(`<span class="chip warn"><strong>${review}</strong> need review</span>`);
  for (const [name, count] of Object.entries(byClass).sort((a, b) => b[1] - a[1])) {
    chips.push(`<span class="chip">${esc(name)}: <strong>${count}</strong></span>`);
  }
  $("summary").innerHTML = chips.join("");
}

/* Export: the Devices sheet/CSV use the required 20-field layout, in
   order. Summary counts by device type; JSON keeps full records plus
   the same device fields. */
const DEVICE_HEADERS = ["Room", "Rack", "Record", "Face", "Device ID",
  "Parent device", "Bay", "Start U", "Height U", "Device type", "Vendor",
  "Model", "Serial", "Asset tag", "Hostname", "Other labels", "Source",
  "AI confidence", "Status", "Review date"];
const EQUIPMENT_TYPES = ["Server", "Network switch", "Router", "Firewall",
  "Patch panel", "Rack cabinet", "Empty rack space", "HVAC unit", "PDU",
  "Battery string"];

function inventorySummary() {
  const counts = {};
  let review = 0;
  for (const r of state.inventory) {
    counts[r.class] = (counts[r.class] || 0) + 1;
    if (r.review_status === "needs_review") review++;
  }
  const types = [...EQUIPMENT_TYPES,
    ...Object.keys(counts).filter((t) => !EQUIPMENT_TYPES.includes(t)).sort()];
  return { counts, types, review, total: state.inventory.length };
}

function faceFromView(view) {
  const v = String(view || "").trim();
  const lower = v.toLowerCase();
  if (lower.includes("back") || lower.includes("rear")) return "Rear";
  if (lower.includes("front")) return "Front";
  return v;
}
function looksLikeSerial(text) {
  const t = String(text || "").trim();
  return t.length >= 6 && !/\s/.test(t) && /[0-9]/.test(t) &&
    /^[A-Za-z0-9][A-Za-z0-9\-_./]*$/.test(t);
}
function serialAndLabels(r) {
  let serial = String(r.serial || "").trim();
  const labels = [];
  const addLabel = (v) => {
    const t = String(v || "").trim();
    if (t && t !== serial && !labels.includes(t)) labels.push(t);
  };
  const serialText = String(r.serial_text || "").trim();
  if (!serial && looksLikeSerial(serialText)) serial = serialText;
  else addLabel(serialText);
  addLabel(r.label_text);
  addLabel(r.ocr_text);
  addLabel(r.text);
  addLabel(r.other_labels);
  return { serial, otherLabels: labels.join("; ") };
}
function statusLabel(status) {
  return { needs_review: "Needs review", pending: "Pending",
    confirmed: "Confirmed" }[status] || String(status || "");
}
function reviewDate(capturedAt) {
  if (!capturedAt) return "";
  const d = new Date(capturedAt);
  if (Number.isNaN(d.getTime())) return String(capturedAt).slice(0, 10);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function deviceRecord(r, index) {
  const { serial, otherLabels } = serialAndLabels(r);
  const rackMounted = lookupClass(r.class).rack_mounted;
  const confidence = r.confidence == null || r.confidence === ""
    ? "" : Math.round(Number(r.confidence) * 100) / 100;
  return {
    room: r.room || "",
    rack: r.rack || "",
    record: index + 1,
    face: faceFromView(r.view),
    device_id: "DEV-" + String(index + 1).padStart(4, "0"),
    parent_device: rackMounted && r.rack ? r.rack : "",
    bay: r.bay || "",
    start_u: r.u_position ?? "",
    height_u: r.u_height ?? "",
    device_type: r.class || "",
    vendor: r.vendor || r.manufacturer || "",
    model: r.model || "",
    serial,
    asset_tag: r.asset_tag || r.assetTag || "",
    hostname: r.hostname || "",
    other_labels: otherLabels,
    source: r.source_image || "",
    ai_confidence: confidence,
    status: statusLabel(r.review_status),
    review_date: reviewDate(r.captured_at),
  };
}
const DEVICE_KEYS = ["room", "rack", "record", "face", "device_id",
  "parent_device", "bay", "start_u", "height_u", "device_type", "vendor",
  "model", "serial", "asset_tag", "hostname", "other_labels", "source",
  "ai_confidence", "status", "review_date"];
function deviceRows() {
  return state.inventory.map((r, i) => {
    const rec = deviceRecord(r, i);
    return DEVICE_KEYS.map((k) => rec[k]);
  });
}

/* Space and capacity: per-room aggregates. Rack count is distinct rack
   tags in the room (fallback: one rack per source capture when rack tags
   are missing). Largest free block is an estimate from device U
   positions/heights and Empty rack space detections. Room area is the
   entered tag value when present; otherwise modelled as rack footprint
   / 0.30 (footprint assumed 30% of room area), indicative only. */
const SPACE_HEADERS = ["Room", "Rack", "Record", "Total U", "U used",
  "Occupancy", "Empty racks", "Racks under 25%", "Racks over 80%",
  "Largest free block (U)", "Room area, modelled (m\u00b2, indicative)",
  "Rack footprint (m\u00b2, 0.6 m\u00b2 per rack)"];
const SPACE_KEYS = ["room", "rack", "record", "total_u", "u_used",
  "occupancy", "empty_racks", "racks_under_25", "racks_over_80",
  "largest_free_block_u", "room_area_modelled_m2", "rack_footprint_m2"];
const round1 = (v) => Math.round(v * 10) / 10;

function largestFreeBlock(rack) {
  const height = rack.height;
  const candidates = [];
  const intervals = [];
  for (const r of rack.rows) {
    if (r.class === "Empty rack space") {
      if (Number(r.u_height) > 0) candidates.push(Number(r.u_height));
      continue;
    }
    if (!lookupClass(r.class).rack_mounted) continue;
    const start = Number(r.u_position), h = Number(r.u_height);
    if (start > 0 && h > 0) {
      intervals.push([Math.max(1, start),
        Math.min(height, start + h - 1)]);
    }
  }
  if (intervals.length) {
    intervals.sort((a, b) => a[0] - b[0]);
    let cursor = 1, largest = 0;
    for (const [lo, hi] of intervals) {
      if (lo > cursor) largest = Math.max(largest, lo - cursor);
      cursor = Math.max(cursor, hi + 1);
    }
    if (cursor <= height) largest = Math.max(largest, height - cursor + 1);
    candidates.push(largest);
  } else if (!candidates.length) {
    candidates.push(Math.max(0, height - rack.used));
  }
  return Math.min(height, Math.max(0, ...candidates));
}

function spaceCapacity() {
  const rooms = new Map();
  for (const r of state.inventory) {
    const roomName = r.room || "";
    if (!rooms.has(roomName)) {
      rooms.set(roomName, { room: roomName, racks: new Map(), area: "" });
    }
    const room = rooms.get(roomName);
    if (room.area === "" && Number(r.room_area) > 0) {
      room.area = Number(r.room_area);
    }
    const rackKey = r.rack || ("capture:" + (r.source_image || "untagged"));
    if (!room.racks.has(rackKey)) {
      room.racks.set(rackKey, { height: 42, used: 0, rows: [] });
    }
    const rack = room.racks.get(rackKey);
    rack.rows.push(r);
    if (Number(r.rack_height) > 0) rack.height = Number(r.rack_height);
    if (lookupClass(r.class).rack_mounted &&
        r.class !== "Rack cabinet" && r.class !== "Empty rack space") {
      rack.used += Number(r.u_height) || 0;
    }
  }
  return [...rooms.values()].map((room) => {
    const racks = [...room.racks.values()].map((rack) => ({
      ...rack, used: Math.min(rack.height, rack.used),
    }));
    const rackCount = racks.length;
    const totalU = racks.reduce((n, r) => n + r.height, 0);
    const usedU = racks.reduce((n, r) => n + r.used, 0);
    const footprint = round1(rackCount * 0.6);
    return {
      room: room.room,
      rack: rackCount === 1 ? "1 rack" : `${rackCount} racks`,
      record: rackCount,
      total_u: totalU,
      u_used: usedU,
      occupancy: totalU ? round1(usedU / totalU * 100) : 0,
      empty_racks: racks.filter((r) => r.used === 0).length,
      racks_under_25: racks.filter((r) =>
        r.height && r.used / r.height < 0.25).length,
      racks_over_80: racks.filter((r) =>
        r.height && r.used / r.height > 0.8).length,
      largest_free_block_u: racks.length
        ? Math.max(...racks.map(largestFreeBlock)) : 0,
      room_area_modelled_m2: room.area !== ""
        ? round1(room.area) : round1(footprint / 0.30),
      rack_footprint_m2: footprint,
    };
  });
}
function spaceRows() {
  return spaceCapacity().map((rec) => SPACE_KEYS.map((k) => rec[k]));
}

/* Cabling: one row per Room + Rack + Face group. The detector has no
   cable class and pixel colour share does not map to cable counts
   (validated on test images: saturated blue was 7.3% of pixels from
   about four cables; grey/white is equipment and walls), so Cables
   seen is left blank for manual entry, Cable observations is 0, and
   the rating is "not assessed" rather than a fabricated judgement. */
const CABLING_HEADERS = ["Room", "Rack", "Record", "Face",
  "Cable observations", "Cable-management rating",
  "Cables seen (colour ~count)", "Active devices", "With legible label",
  "Labelled %", "Label observations"];
const CABLING_KEYS = ["room", "rack", "record", "face",
  "cable_observations", "cable_management_rating", "cables_seen",
  "active_devices", "with_legible_label", "labelled_percent",
  "label_observations"];
const ACTIVE_DEVICE_TYPES = new Set(["Server", "Network switch", "Router",
  "Firewall", "Optical transport shelf", "Patch panel", "Storage array",
  "KVM console", "PDU", "UPS", "Rectifier"]);
function isActiveDevice(r) { return ACTIVE_DEVICE_TYPES.has(r.class); }
function hasLegibleLabel(r) {
  const { serial, otherLabels } = serialAndLabels(r);
  return Boolean(serial || otherLabels);
}
function rackLabel(room, record) {
  if (room && record) return `${room} / ${record}`;
  return record || room || "";
}
function cabling() {
  const groups = new Map();
  for (const r of state.inventory) {
    const face = faceFromView(r.view).toLowerCase();
    const key = [r.room || "", r.rack || "", face].join("\u0000");
    if (!groups.has(key)) {
      groups.set(key, { room: r.room || "", record: r.rack || "",
        face, rows: [] });
    }
    groups.get(key).rows.push(r);
  }
  return [...groups.values()].map((g) => {
    const active = g.rows.filter(isActiveDevice);
    const legible = active.filter(hasLegibleLabel).length;
    const ocrPresent = g.rows.some((r) =>
      String(r.capture_label_text || "").trim());
    return {
      room: g.room,
      rack: rackLabel(g.room, g.record),
      record: g.record,
      face: g.face,
      cable_observations: 0,
      cable_management_rating: "not assessed",
      cables_seen: "",
      active_devices: active.length,
      with_legible_label: legible,
      labelled_percent: active.length
        ? round1(legible / active.length * 100) : "",
      label_observations: ocrPresent && legible === 0 ? 1 : 0,
    };
  });
}
function cablingRows() {
  return cabling().map((rec) => CABLING_KEYS.map((k) => rec[k]));
}

/* Anomalies: evidence-based findings only. Loose-cabling detection
   needs a dedicated model and site photos; it is not claimed here. */
const ANOMALY_HEADERS = ["Room", "Rack", "Record", "U range", "Anomaly",
  "Severity", "Observation (AI, on the photo)", "Photo face", "Photo ID",
  "Recommendation", "AI kind"];
const ANOMALY_KEYS = ["room", "rack", "record", "u_range", "anomaly",
  "severity", "observation", "photo_face", "photo_id", "recommendation",
  "ai_kind"];
function photoId(r) {
  const text = `${r.source_image || ""}|${r.capture_id || ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 7);
}
function uRange(r) {
  const start = Number(r.u_position), h = Number(r.u_height);
  if (!(start > 0)) return "-";
  return h > 1 ? `U${start}-U${start + h - 1}` : `U${start}`;
}
function anomalies() {
  const out = [];
  const add = (r, anomaly, severity, observation, recommendation, kind) => {
    out.push({
      room: r.room || "", rack: rackLabel(r.room || "", r.rack || ""),
      record: r.rack || "", u_range: uRange(r), anomaly, severity,
      observation, photo_face: faceFromView(r.view).toLowerCase(),
      photo_id: photoId(r), recommendation, ai_kind: kind,
    });
  };
  for (const r of state.inventory) {
    if (r.review_status === "needs_review") {
      const conf = r.confidence == null ? "unknown"
        : Number(r.confidence).toFixed(2);
      add(r, "Low-confidence detection", "Medium",
        `${r.class} detected at ${conf} confidence, below review threshold.`,
        "Verify on site and confirm or correct the record.",
        "low_confidence_detection");
    }
    if (isActiveDevice(r) && !hasLegibleLabel(r)) {
      add(r, "Unlabelled active device", "Medium",
        `${r.class} with no legible label in the photo.`,
        "Fit or photograph an asset label; record serial and asset tag.",
        "unlabelled_active_device");
    }
    if (r.class === "Empty rack space") {
      const h = Number(r.u_height) || 0;
      const rackH = Number(r.rack_height) || 42;
      if (h >= 8 || (rackH && h / rackH >= 0.25)) {
        add(r, "Large empty rack space", "Low",
          `Contiguous empty rack space of about ${h}U.`,
          "Record as available capacity; fit blanking panels where airflow requires.",
          "large_empty_space");
      }
    }
  }
  // Capacity anomalies per Room + Rack.
  const racks = new Map();
  for (const r of state.inventory) {
    const key = [r.room || "", r.rack || ""].join("\u0000");
    if (!racks.has(key)) {
      racks.set(key, { room: r.room || "", rack: r.rack || "",
        height: 42, used: 0, first: r });
    }
    const rack = racks.get(key);
    if (Number(r.rack_height) > 0) rack.height = Number(r.rack_height);
    if (lookupClass(r.class).rack_mounted &&
        r.class !== "Rack cabinet" && r.class !== "Empty rack space") {
      rack.used += Number(r.u_height) || 0;
    }
  }
  for (const rack of racks.values()) {
    const used = Math.min(rack.height, rack.used);
    const pct = rack.height ? used / rack.height * 100 : 0;
    if (pct > 80) {
      add(rack.first, "Rack over 80% occupied", "Medium",
        `Rack occupancy is ${round1(pct)}% (${used}U of ${rack.height}U used).`,
        "Plan capacity relief or additional rack space.",
        "rack_over_80_percent");
    } else if (pct < 25) {
      add(rack.first, "Rack under 25% occupied", "Low",
        `Rack occupancy is ${round1(pct)}% (${used}U of ${rack.height}U used).`,
        "Review consolidation or record as available capacity.",
        "rack_under_25_percent");
    }
  }
  // Missing location tags, one per capture group.
  const seen = new Set();
  for (const r of state.inventory) {
    if (r.room && r.rack) continue;
    const key = [r.source_image || "", r.capture_id || "",
      r.room || "", r.rack || ""].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    add(r, "Missing location tags", "Medium",
      "Capture has no room/rack tag.",
      "Tag the capture with room and rack before issuing the report.",
      "missing_location_tags");
  }
  const rank = { High: 0, Medium: 1, Low: 2 };
  return out.sort((a, b) => (rank[a.severity] - rank[b.severity]) ||
    a.room.localeCompare(b.room) || a.record.localeCompare(b.record));
}
function anomalyRows() {
  return anomalies().map((rec) => ANOMALY_KEYS.map((k) => rec[k]));
}

function download(filename, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function exportCsv() {
  const cell = (v, key) => {
    const text = key === "ai_confidence" && typeof v === "number"
      ? v.toFixed(2) : String(v ?? "");
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [DEVICE_HEADERS.map((h) => cell(h)).join(",")].concat(
    deviceRows().map((row) =>
      row.map((v, i) => cell(v, DEVICE_KEYS[i])).join(",")));
  download("inventory.csv", lines.join("\n"), "text/csv");
}
function exportJson() {
  const s = inventorySummary();
  download("inventory.json", JSON.stringify({
    generated_at: new Date().toISOString(),
    summary: { total_items: s.total, needs_review: s.review,
      by_equipment_type: Object.fromEntries(
        s.types.map((t) => [t, s.counts[t] || 0])) },
    devices: state.inventory.map((r, i) => deviceRecord(r, i)),
    space_and_capacity: spaceCapacity(),
    cabling: cabling(),
    anomalies: anomalies(),
    items: state.inventory.map((r, i) => ({ ...r, ...deviceRecord(r, i) })),
  }, null, 2), "application/json");
}

/* Minimal XLSX writer (stored ZIP, inline strings, no external library). */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++)
    c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xff];
  return (c ^ -1) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameB = enc.encode(name), data = enc.encode(text);
    const crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
    head.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(head.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true); cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const cenSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)],
    { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
const xmlEsc = (v) => String(v ?? "").replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function sheetXml(rows, widths, formatCols = {}) {
  const colName = (i) => {
    let s = ""; i++;
    while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = (i - m - 1) / 26; }
    return s;
  };
  const cols = widths.map((w, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  const body = rows.map((row, r) => `<row r="${r + 1}">` + row.map((v, c) => {
    const ref = colName(c) + (r + 1);
    const style = r === 0 ? ' s="1"'
      : formatCols[c] ? ` s="${formatCols[c]}"` : "";
    return typeof v === "number" && Number.isFinite(v)
      ? `<c r="${ref}"${style}><v>${v}</v></c>`
      : `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  }).join("") + "</row>").join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${colName(rows[0].length - 1)}${rows.length}"/></worksheet>`;
}
function exportExcel() {
  const s = inventorySummary();
  const summaryRows = [["Device type", "Count"],
    ...s.types.map((t) => [t, s.counts[t] || 0]),
    ["Total items", s.total], ["Needs review", s.review]];
  const detailRows = [DEVICE_HEADERS, ...deviceRows()];
  const spaceDetailRows = [SPACE_HEADERS, ...spaceRows()];
  const cablingDetailRows = [CABLING_HEADERS, ...cablingRows()];
  const anomalyDetailRows = [ANOMALY_HEADERS, ...anomalyRows()];
  const files = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet5.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Devices" sheetId="2" r:id="rId2"/><sheet name="Space and capacity" sheetId="3" r:id="rId3"/><sheet name="Cabling" sheetId="4" r:id="rId4"/><sheet name="Anomalies" sheetId="5" r:id="rId5"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet5.xml"/><Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.0"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ["xl/worksheets/sheet1.xml", sheetXml(summaryRows, [28, 12])],
    ["xl/worksheets/sheet2.xml", sheetXml(detailRows,
      [18, 12, 10, 10, 12, 14, 10, 10, 10, 20, 16, 18, 20, 14, 20, 24, 26,
        14, 14, 13], { 17: 2 })],
    ["xl/worksheets/sheet3.xml", sheetXml(spaceDetailRows,
      [20, 12, 10, 10, 10, 12, 12, 16, 15, 20, 34, 34],
      { 5: 3, 10: 3, 11: 3 })],
    ["xl/worksheets/sheet4.xml", sheetXml(cablingDetailRows,
      [20, 24, 14, 10, 18, 24, 28, 15, 18, 12, 18], { 9: 3 })],
    ["xl/worksheets/sheet5.xml", sheetXml(anomalyDetailRows,
      [20, 24, 14, 12, 28, 12, 52, 12, 12, 52, 26])],
  ];
  download("inventory.xlsx", zipStore(files));
}

/* ---------------- sample data (clearly labelled) ---------------- */
function loadSample() {
  const sample = [
    ["Rack cabinet", "passive", 0.97, null], ["Network switch", "active", 0.91, 40],
    ["Server", "active", 0.88, 36], ["Server", "active", 0.42, 22],
    ["Patch panel", "active", 0.79, 42], ["Blanking panel", "passive", 0.83, 12],
    ["PDU", "active", 0.76, 4], ["HVAC unit", "passive", 0.9, null],
  ];
  for (const [name, category, confidence, u] of sample) {
    state.inventory.push({
      site: "SAMPLE Site (sample data)", room: "Sample Hall", row: "A",
      rack: "A-01", view: name === "HVAC unit" ? "hvac" : "front",
      class: name, category, confidence, u_position: u, u_height: 1,
      vendor: "", model: "", asset_tag: "", hostname: "",
      room_area: "", rack_height: 42,
      serial: "", label_text: "", serial_text: "",
      capture_id: "", capture_label_text: "",
      bbox_x: null, bbox_y: null, bbox_width: null,
      bbox_height: null, source_image: "SAMPLE (sample data)",
      review_status: confidence < 0.5 ? "needs_review" : "pending",
      captured_at: new Date().toISOString(),
    });
  }
  persistInventory();
  renderInventory();
  // Queue demo captures too, so "Run inventory" is clickable after loading sample.
  if (!state.captures.some((c) => c.name.startsWith("SAMPLE-"))) {
    for (const view of ["front", "back", "hvac"]) {
      const canvas = document.createElement("canvas");
      canvas.width = 480; canvas.height = 640;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#1b1f2e"; ctx.fillRect(0, 0, 480, 640);
      ctx.strokeStyle = "#8315f9"; ctx.lineWidth = 4; ctx.strokeRect(90, 40, 300, 560);
      for (let i = 0; i < 10; i++) {
        ctx.fillStyle = i % 3 ? "#2a3049" : "#3b2a5e";
        ctx.fillRect(105, 60 + i * 54, 270, 40);
        ctx.fillStyle = "#0f9d63";
        ctx.beginPath(); ctx.arc(125, 80 + i * 54, 5, 0, 7); ctx.fill();
      }
      ctx.fillStyle = "#ffffff"; ctx.font = "bold 26px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("SAMPLE " + view.toUpperCase(), 240, 625);
      addCapture("SAMPLE-rack-" + view + ".jpg", canvas.toDataURL("image/jpeg", 0.9), 480, 640);
    }
  }
  $("run-all").disabled = false;
  setStatus("run-status", "Sample data loaded. 3 sample captures queued.", "ok");
}

/* ---------------- wiring ---------------- */
document.addEventListener("DOMContentLoaded", async () => {
  loadSettings();
  await loadTaxonomy();
  restoreInventory();
  renderInventory();

  document.querySelectorAll("[data-engine]").forEach((btn) =>
    btn.addEventListener("click", () => setEngine(btn.dataset.engine)));
  $("load-model").addEventListener("click", loadSelfHostedModel);
  $("save-settings").addEventListener("click", saveSettings);
  $("clear-key").addEventListener("click", () => {
    localStorage.removeItem(LS.key);
    $("api-key").value = "";
    setStatus("settings-status", "API key cleared.", "ok");
  });

  const dropzone = $("dropzone");
  const fileInput = $("file-input");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") fileInput.click();
  });
  fileInput.addEventListener("change", () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    handleFiles(files);
  });
  for (const event of ["dragover", "dragenter"]) {
    dropzone.addEventListener(event, (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
  }
  for (const event of ["dragleave", "drop"]) {
    dropzone.addEventListener(event, (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
    });
  }
  dropzone.addEventListener("drop", (e) => handleFiles(e.dataTransfer.files));

  initSources();
  $("run-all").addEventListener("click", runAll);
  $("load-sample").addEventListener("click", loadSample);
  $("filter-review").addEventListener("change", renderInventory);
  $("export-excel").addEventListener("click", exportExcel);
  $("export-csv").addEventListener("click", exportCsv);
  $("export-json").addEventListener("click", exportJson);
  $("clear-inventory").addEventListener("click", () => {
    state.inventory = [];
    persistInventory();
    renderInventory();
  });
  $("inventory-table").addEventListener("click", (e) => {
    const confirmIdx = e.target.dataset?.confirm;
    const removeIdx = e.target.dataset?.remove;
    if (confirmIdx !== undefined) {
      state.inventory[Number(confirmIdx)].review_status = "confirmed";
    } else if (removeIdx !== undefined) {
      state.inventory.splice(Number(removeIdx), 1);
    } else {
      return;
    }
    persistInventory();
    renderInventory();
  });
});

/* ---------------- sources: file / webcam / stream ---------------- */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src; el.onload = resolve; el.onerror = reject;
    document.head.appendChild(el);
  });
}

function frameToCapture(video, name) {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth; canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  addCapture(name, canvas.toDataURL("image/jpeg", 0.92), canvas.width, canvas.height);
}

let webcamStream = null;
async function startWebcam() {
  try {
    webcamStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 } }, audio: false,
    });
    $("webcam-video").srcObject = webcamStream;
    $("webcam-capture").disabled = false;
    $("webcam-stop").disabled = false;
    $("webcam-start").disabled = true;
    setStatus("webcam-status", "Camera live.", "ok");
  } catch (err) {
    setStatus("webcam-status", "Camera blocked: " + err.message, "error");
  }
}
function stopWebcam() {
  if (webcamStream) webcamStream.getTracks().forEach((t) => t.stop());
  webcamStream = null;
  $("webcam-video").srcObject = null;
  $("webcam-capture").disabled = true;
  $("webcam-stop").disabled = true;
  $("webcam-start").disabled = false;
  setStatus("webcam-status", "Camera stopped.");
}

/* Phone source: QR opens this tool on the phone; photos travel phone -> desktop
   over a WebRTC data channel (PeerJS cloud signalling). No server of ours. */
let phonePeer = null;
async function startPhoneReceiver() {
  const status = (m, k) => setStatus("phone-status", m, k);
  try {
    if (!window.Peer) await loadScript("assets/vendor/peerjs.min.js");
    if (!window.QRCode) await loadScript("assets/vendor/qrcode.min.js");
  } catch (_) {
    status("Could not load the phone-link libraries. Check your connection and tap New code.", "error");
    return;
  }
  if (localStorage.getItem("dcia_external_features") !== "1") {
    // Strict self-hosted CSP: PeerJS cloud signalling is an external
    // connection and is blocked by design (see SECURITY.md). Still render
    // the QR so the layout is intact, with an honest status.
    const id = (crypto.randomUUID ? crypto.randomUUID() : "phone-" + Date.now());
    const url = location.origin + location.pathname + "?phone=" + encodeURIComponent(id);
    $("phone-qr").innerHTML = "";
    new QRCode($("phone-qr"), { text: url, width: 210, height: 210, colorDark: "#14161f" });
    status("Phone capture is unavailable with the built-in model selected. Select the Roboflow workflow tab to use phone capture, or use File / Webcam.", "error");
    return;
  }
  if (phonePeer) phonePeer.destroy();
  phonePeer = new Peer();
  phonePeer.on("open", (id) => {
    const url = location.origin + location.pathname + "?phone=" + encodeURIComponent(id);
    $("phone-qr").innerHTML = "";
    new QRCode($("phone-qr"), { text: url, width: 210, height: 210, colorDark: "#14161f" });
    status("Waiting for phone. Scan the code to connect.");
  });
  phonePeer.on("connection", (conn) => {
    status("Phone connected. Take photos on the phone; they will appear here.", "ok");
    conn.on("data", (msg) => {
      if (msg && msg.dataUrl) {
        addCapture(msg.name || "phone-capture.jpg", msg.dataUrl, msg.width || 0, msg.height || 0);
        status(`Received ${msg.name || "photo"} from phone. ${plural(state.captures.length, "capture")} queued.`, "ok");
      }
    });
    conn.on("close", () => status("Phone disconnected. Scan again to reconnect."));
  });
  phonePeer.on("error", (err) => status("Phone link error: " + err.type + ". Tap New code to retry.", "error"));
}

/* Phone side: opened via QR (?phone=<peer id>). Capture and send to desktop. */
async function initPhoneSender(peerId) {
  document.querySelector(".shell").innerHTML = `
    <div style="max-width:560px;margin:0 auto;padding:28px 20px;font-family:Inter,system-ui,sans-serif">
      <h1 style="font-size:22px;margin:0 0 6px">Phone camera</h1>
      <p style="color:#6b7280;margin:0 0 18px">Photograph rack fronts, backs, HVAC and power. Each photo is sent to the desktop tool and queued for inventory.</p>
      <video id="phone-video" autoplay playsinline muted style="width:100%;border-radius:14px;background:#14161f"></video>
      <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
        <button id="phone-snap" class="btn btn-primary" type="button">Take photo &amp; send</button>
        <label class="btn" style="cursor:pointer">Choose from gallery
          <input id="phone-file" type="file" accept="image/*" capture="environment" hidden>
        </label>
      </div>
      <p id="phone-send-status" class="status" role="status" style="margin-top:14px">Connecting to desktop...</p>
    </div>`;
  const status = (m, k) => setStatus("phone-send-status", m, k);
  let conn = null;
  try {
    if (!window.Peer) await loadScript("assets/vendor/peerjs.min.js");
    const peer = new Peer();
    peer.on("open", () => {
      conn = peer.connect(peerId, { reliable: true });
      conn.on("open", () => status("Connected to desktop. Ready to send.", "ok"));
      conn.on("error", (e) => status("Connection error: " + e.type, "error"));
    });
    peer.on("error", (e) => status("Connection error: " + e.type + ". Re-scan the QR code.", "error"));
  } catch (_) {
    status("Could not load the connection library.", "error");
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 } }, audio: false,
    });
    $("phone-video").srcObject = stream;
  } catch (_) {
    status("Camera blocked. Use Choose from gallery instead.", "error");
  }
  let seq = 0;
  const send = (dataUrl, width, height) => {
    if (!conn || !conn.open) { status("Not connected yet. Wait a moment, then retry.", "error"); return; }
    seq += 1;
    conn.send({ name: `phone-${String(seq).padStart(3, "0")}.jpg`, dataUrl, width, height });
    status(`Sent photo ${seq} to desktop.`, "ok");
  };
  $("phone-snap").addEventListener("click", () => {
    const v = $("phone-video");
    if (!v.videoWidth) { status("Camera not ready yet.", "error"); return; }
    const canvas = document.createElement("canvas");
    canvas.width = v.videoWidth; canvas.height = v.videoHeight;
    canvas.getContext("2d").drawImage(v, 0, 0);
    send(canvas.toDataURL("image/jpeg", 0.92), canvas.width, canvas.height);
  });
  $("phone-file").addEventListener("change", async (e) => {
    for (const file of e.target.files) {
      const img = await readImageFile(file);
      send(img.dataUrl, img.width, img.height);
    }
  });
}

/* Network / CCTV stream: HLS, MJPEG, or snapshot URL. */
let networkHls = null;
async function connectNetwork() {
  const url = $("network-url").value.trim();
  if (!url) { setStatus("network-status", "Enter a stream URL first.", "error"); return; }
  const video = $("network-video"), img = $("network-img");
  video.classList.add("hidden"); img.classList.add("hidden");
  $("network-capture").disabled = true;
  if (/\.m3u8($|\?)/i.test(url)) {
    video.classList.remove("hidden");
    video.crossOrigin = "anonymous";
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = url;
    } else {
      try {
        if (!window.Hls) await loadScript("assets/vendor/hls.min.js");
        if (networkHls) networkHls.destroy();
        networkHls = new Hls();
        networkHls.loadSource(url);
        networkHls.attachMedia(video);
        networkHls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) setStatus("network-status", "Stream error: " + data.details, "error");
        });
      } catch (_) {
        setStatus("network-status", "Could not load the HLS player.", "error");
        return;
      }
    }
    video.onloadeddata = () => {
      $("network-capture").disabled = false;
      setStatus("network-status", "Stream live. Capture frames as needed.", "ok");
    };
    video.onerror = () => setStatus("network-status", "Could not play that stream URL.", "error");
  } else {
    img.crossOrigin = "anonymous";
    img.onload = () => {
      $("network-capture").disabled = false;
      setStatus("network-status", "Camera feed live. Capture frames as needed.", "ok");
    };
    img.onerror = () => setStatus("network-status", "Could not load that URL. Check it is an MJPEG or snapshot feed.", "error");
    img.src = url;
    img.classList.remove("hidden");
  }
}
function captureNetwork() {
  const video = $("network-video"), img = $("network-img");
  try {
    if (!video.classList.contains("hidden") && video.videoWidth) {
      frameToCapture(video, "cctv-frame.jpg");
    } else if (!img.classList.contains("hidden") && img.naturalWidth) {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      addCapture("cctv-frame.jpg", canvas.toDataURL("image/jpeg", 0.92), canvas.width, canvas.height);
    } else {
      setStatus("network-status", "Stream not ready yet.", "error");
      return;
    }
    setStatus("network-status", `Frame captured. ${plural(state.captures.length, "capture")} queued.`, "ok");
  } catch (_) {
    setStatus("network-status", "Frame capture blocked by cross-origin rules on that camera. Use a snapshot URL with CORS enabled, or the File source.", "error");
  }
}

async function addImageUrl() {
  const url = $("image-url").value.trim();
  if (!url) { setStatus("image-url-status", "Enter an image URL first.", "error"); return; }
  setStatus("image-url-status", "Loading image...");
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const blob = await resp.blob();
    const img = await readImageFile(new File([blob], "url-image.jpg", { type: blob.type }));
    addCapture(url.split("/").pop().split("?")[0] || "url-image.jpg", img.dataUrl, img.width, img.height);
    setStatus("image-url-status", `Image added. ${plural(state.captures.length, "capture")} queued.`, "ok");
  } catch (err) {
    setStatus("image-url-status", "Could not load that image (" + err.message + "). The host may block cross-origin access.", "error");
  }
}

function initSources() {
  const phoneId = new URLSearchParams(location.search).get("phone");
  if (phoneId) { initPhoneSender(phoneId); return; }

  document.querySelectorAll(".source-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".source-item").forEach((b) => b.classList.toggle("active", b === btn));
      ["file", "webcam", "stream"].forEach((name) =>
        $("panel-" + name).classList.toggle("hidden", name !== btn.dataset.source));
      if (btn.dataset.source === "stream" && !phonePeer) startPhoneReceiver();
    });
  });
  document.querySelectorAll(".stream-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".stream-tab").forEach((t) => t.classList.toggle("active", t === tab));
      ["phone", "network", "url"].forEach((name) =>
        $("stream-" + name).classList.toggle("hidden", name !== tab.dataset.stream));
    });
  });

  $("webcam-start").addEventListener("click", startWebcam);
  $("webcam-stop").addEventListener("click", stopWebcam);
  $("webcam-capture").addEventListener("click", () => {
    const v = $("webcam-video");
    if (!v.videoWidth) { setStatus("webcam-status", "Camera not ready yet.", "error"); return; }
    frameToCapture(v, "webcam-capture.jpg");
    setStatus("webcam-status", `Photo captured. ${plural(state.captures.length, "capture")} queued.`, "ok");
  });
  $("phone-new-code").addEventListener("click", startPhoneReceiver);
  $("network-connect").addEventListener("click", connectNetwork);
  $("network-capture").addEventListener("click", captureNetwork);
  $("image-url-add").addEventListener("click", addImageUrl);
}
