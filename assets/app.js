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
  baseline: [],   // imported customer baseline records
  manual: [],     // imported manual-check records
  includePending: false,
  role: "Admin",
  config: null,
  editingIndex: null,
  twin: null,
  twinCaptures: [], // capture tags restored from a project file (no images)
  running: false,       // a batch run is in progress
  batchComplete: false, // last batch finished; offer clear-and-next
  savedSession: null,   // persisted inventory awaiting explicit resume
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
  if (!el) return;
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
    $("engine-meta").textContent = "11 classes";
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
  state.batchComplete = false;
  // Starting a new batch supersedes an unresumed previous-session offer.
  if (state.savedSession && !name.startsWith("SAMPLE-")) {
    state.savedSession = null; renderResumeBanner();
  }
  if (opts.render !== false) renderCaptures();
  updateCaptureControls();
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
  if (state.running) {
    setStatus("run-status", "A batch is processing. Wait for it to finish, then add the next batch.", "error");
    return;
  }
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
  updateCaptureControls();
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
      <div class="capture-tags">
        <input type="text" data-cap-room="${cap.id}" value="${esc(cap.tags.room || "")}" placeholder="Room" aria-label="Room">
        <input type="text" data-cap-rack="${cap.id}" value="${esc(cap.tags.rack || "")}" placeholder="Rack ID" aria-label="Rack ID">
        <select data-cap-view="${cap.id}" aria-label="View">
          ${["mixed","front","back","hvac","power","room","serial-closeup"].map((v) =>
            `<option value="${v}"${cap.tags.view === v ? " selected" : ""}>${{mixed:"Mixed",front:"Rack front",back:"Rack back",hvac:"HVAC",power:"Power",room:"Room overview","serial-closeup":"Serial close-up"}[v]}</option>`).join("")}
        </select>
      </div>
      ${cap.labelsText ? `<div class="tags">Label text: ${esc(cap.labelsText.slice(0, 120))}</div>` : ""}
      <button class="btn btn-small btn-ghost btn-danger capture-remove" type="button"
        data-remove-capture="${cap.id}"${state.running || !Audit.can(state.role, "capture") ? " disabled" : ""}>Remove photo</button>
    </div>
  </div>`;
}

function renderCaptures() {
  const list = $("capture-list");
  if (list) {
    list.innerHTML = state.captures.length
      ? state.captures.map(captureCardHtml).join("")
      : '<div class="capture-empty">No captures queued. Add photos above to start a batch.</div>';
  }
  updateCaptureControls();
}

/* Capture lifecycle: clear / new batch / reset. Clearing captures keeps
   the inventory and review state; reset clears the whole session. */
function updateCaptureControls() {
  const canCapture = Audit.can(state.role, "capture");
  const has = state.captures.length > 0;
  const set = (id, disabled) => { const el = $(id); if (el) el.disabled = disabled; };
  set("run-all", !canCapture || !has || state.running);
  set("clear-captures", !canCapture || !has || state.running);
  set("new-batch", !canCapture || !has || state.running);
  set("clear-and-next", !canCapture || state.running);
  set("load-sample", !canCapture || state.running);
  const count = $("capture-count");
  if (count) {
    const done = state.captures.filter((c) => c.status === "done").length;
    count.textContent = !has ? "No captures queued."
      : `${plural(state.captures.length, "capture")} in this batch` +
        (done ? `, ${done} processed` : "") + ".";
  }
  const bar = $("batch-complete");
  if (bar) bar.classList.toggle("hidden", !(state.batchComplete && has));
}
function revokeCaptureUrls(cap) {
  for (const url of [cap.dataUrl, cap.annotatedUrl]) {
    if (typeof url === "string" && url.startsWith("blob:")) {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
  }
}
function removeCapture(id) {
  if (state.running || !Audit.can(state.role, "capture")) return false;
  const idx = state.captures.findIndex((c) => c.id === Number(id));
  if (idx < 0) return false;
  const [removed] = state.captures.splice(idx, 1);
  revokeCaptureUrls(removed);
  if (!state.captures.length) state.batchComplete = false;
  renderCaptures();
  refreshTwin(); // draft placeholder racks follow the capture queue
  setStatus("run-status",
    `Removed ${removed.name}. ${plural(state.captures.length, "capture")} queued. Inventory kept.`, "ok");
  return true;
}
function clearCaptures(opts = {}) {
  if (state.running || !Audit.can(state.role, "capture")) return false;
  const n = state.captures.length;
  for (const cap of state.captures) revokeCaptureUrls(cap);
  state.captures = [];
  state.batchComplete = false;
  const input = $("file-input");
  if (input) input.value = "";
  renderCaptures();
  refreshTwin();
  if (!opts.quiet) {
    setStatus("run-status",
      n ? `Cleared ${plural(n, "capture")}. Inventory and review kept. Add the next batch.` 
        : "No captures to clear.", "ok");
  }
  return true;
}
function newBatch() {
  if (!clearCaptures({ quiet: true })) return false;
  setStatus("run-status", "New batch. Add photos, then run inventory.", "ok");
  const card = $("captures-card");
  if (card?.scrollIntoView) card.scrollIntoView({ behavior: "smooth" });
  const dz = $("dropzone");
  if (dz?.focus) dz.focus({ preventScroll: true });
  return true;
}
function resetSession(opts = {}) {
  if (state.running) return false;
  if (!opts.force && typeof confirm === "function" &&
      !confirm("Reset session? Captures, inventory, review, baseline and manual-check data on this device will be cleared. Configuration and role are kept.")) {
    return false;
  }
  for (const cap of state.captures) revokeCaptureUrls(cap);
  state.captures = [];
  state.inventory = [];
  state.baseline = [];
  state.twinCaptures = [];
  state.manual = [];
  state.includePending = false;
  state.editingIndex = null;
  state.batchComplete = false;
  state.savedSession = null;
  try { localStorage.removeItem(LS.inventory); } catch (_) {}
  renderResumeBanner();
  const setChecked = (id, v) => { const el = $(id); if (el) el.checked = v; };
  setChecked("include-pending", false);
  setChecked("twin-draft", false);
  const filter = $("filter-review");
  if (filter) filter.value = "";
  const edit = $("edit-panel");
  if (edit) edit.classList.add("hidden");
  setStatus("baseline-status", "No baseline imported.");
  setStatus("manual-status", "No manual check imported.");
  setStatus("review-status", "");
  setStatus("report-status", "");
  setStatus("project-status", "");
  renderCaptures();
  renderInventory();
  renderBaselineSummaries();
  setStatus("run-status", "Session reset. Add captures to start a new audit.", "ok");
  return true;
}
document.addEventListener("change", (e) => {
  const el = e.target;
  const roomId = el.dataset?.capRoom, rackId = el.dataset?.capRack,
    viewId = el.dataset?.capView;
  const id = Number(roomId || rackId || viewId);
  if (!id) return;
  const cap = state.captures.find((c) => c.id === id);
  if (!cap) return;
  if (roomId) cap.tags.room = el.value.trim();
  if (rackId) cap.tags.rack = el.value.trim();
  if (viewId) cap.tags.view = el.value;
  for (const r of state.inventory) {
    if (r.capture_id === cap.id) {
      r.room = cap.tags.room; r.rack = cap.tags.rack; r.view = cap.tags.view;
    }
  }
  renderInventory(); refreshTwin();
});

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
      image_width: capture.width || null, image_height: capture.height || null,
      original_class: entry.name, original_u_position: uPos,
      original_u_height: uHeight, corrected: false,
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
  if (state.running || !state.captures.length) return;
  saveSettings();
  if (state.engine === "roboflow" && !$("api-key").value.trim()) {
    setStatus("run-status", "Enter a Roboflow API key in step 1, then run inventory.", "error");
    document.getElementById("settings-card").scrollIntoView({ behavior: "smooth" });
    return;
  }
  state.running = true;
  state.batchComplete = false;
  updateCaptureControls();
  renderCaptures();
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
      if (capture.tags.view === "serial-closeup") {
        const decoded = await Audit.decodeBarcode(capture.dataUrl);
        let value = decoded.ok ? decoded.value : "";
        let source = decoded.ok ? decoded.format : "";
        if (!value && state.engine === "selfhosted") {
          const ocrText = await SelfHosted.ocr(capture.dataUrl);
          const token = (ocrText.match(/[A-Za-z0-9][A-Za-z0-9\-_./]{5,}/g) || [])
            .find((t) => /[0-9]/.test(t));
          if (token) { value = token; source = "label text"; }
        }
        if (value) {
          const targetIdx = $("serial-target").value;
          const target = targetIdx === "" ? null
            : state.inventory[Number(targetIdx)];
          if (target) {
            if (!target.serial) target.serial = value;
            else target.asset_tag = target.asset_tag || value;
            persistInventory();
            renderInventory();
            setStatus("barcode-status",
              `Serial ${value} attached to ${target.class} ${target.rack || ""}.`, "ok");
          } else {
            $("tag-asset-tag").value = value;
            setStatus("barcode-status",
              `Code ${value} (${source}) set as asset tag for the next capture.`, "ok");
          }
          capture.status = "done";
          capture.detections = [];
          done++;
        } else {
          capture.status = "error";
          capture.error = decoded.reason || "No serial code found.";
          setStatus("barcode-status", capture.error, "error");
          failed++;
        }
        updateCaptureCard(capture);
        continue;
      }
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
  state.running = false;
  state.batchComplete = true;
  renderCaptures();
  renderInventory();
  const pending = pendingCount();
  const barText = $("batch-complete-text");
  if (barText) {
    barText.textContent =
      `${plural(done, "capture")} processed` +
      (failed ? `, ${failed} failed` : "") +
      `. ${plural(pending, "item")} pending review. ` +
      "Clear these captures to load the next batch; inventory is kept.";
  }
  setStatus("run-status",
    `Complete: ${plural(done, "capture")} processed` +
    (failed ? `, ${failed} failed` : "") +
    `. Next: review & approval (${plural(pending, "item")} pending), ` +
    "or clear captures and load the next batch.",
    failed ? "error" : "ok");
}

/* ---------------- inventory table / export ---------------- */
function persistInventory() {
  try { localStorage.setItem(LS.inventory, JSON.stringify(state.inventory)); }
  catch (_) { /* storage full: inventory still lives in memory */ }
}
/* The app always opens empty. A persisted inventory is never loaded
   silently: it is offered for explicit resume, so sample data or a
   previous audit never presents as preloaded equipment. */
function checkSavedSession() {
  state.savedSession = null;
  try {
    const saved = JSON.parse(localStorage.getItem(LS.inventory) || "[]");
    if (Array.isArray(saved) && saved.length) {
      state.savedSession = saved.map((r) => ({
        ...r,
        review_status: r.review_status === "confirmed"
          ? "approved" : (r.review_status || "pending"),
      }));
    }
  } catch (_) { state.savedSession = null; }
  renderResumeBanner();
  return state.savedSession;
}
function renderResumeBanner() {
  const bar = $("resume-session");
  if (!bar) return;
  const saved = state.savedSession;
  bar.classList.toggle("hidden", !saved?.length);
  if (!saved?.length) return;
  const isSample = saved.some((r) => String(r.site || "").startsWith("SAMPLE"));
  const text = $("resume-session-text");
  if (text) {
    text.textContent =
      `Previous session found on this device: ${plural(saved.length, "item")}` +
      (isSample ? " (includes sample data)" : "") +
      ". The app has opened empty. Resume it, or discard it and add captures to start a new audit.";
  }
}
function resumePreviousSession() {
  if (!state.savedSession?.length) return false;
  state.inventory = state.savedSession;
  state.savedSession = null;
  renderResumeBanner();
  renderInventory();
  renderBaselineSummaries();
  setStatus("run-status",
    `Previous session resumed: ${plural(state.inventory.length, "item")} restored.`, "ok");
  return true;
}
function discardPreviousSession() {
  if (!state.savedSession) return false;
  state.savedSession = null;
  try { localStorage.removeItem(LS.inventory); } catch (_) {}
  renderResumeBanner();
  setStatus("run-status", "Previous session discarded. Add captures to start a new audit.", "ok");
  return true;
}

/* Saved inventory = approved items. Draft reports may include pending
   items (clearly marked); rejected items never enter a report. */
function reportItems(includePending = state.includePending) {
  return state.inventory.filter((r) =>
    r.review_status === "approved" ||
    (includePending && (r.review_status === "pending" ||
      r.review_status === "needs_review")));
}
function auditRecords(includePending = state.includePending) {
  return reportItems(includePending).map((r, i) => ({
    ...deviceRecord(r, i), row: r.row || "", site: r.site || "",
    view: r.view || "", room_area: r.room_area ?? "",
    rack_height: r.rack_height || 42,
  }));
}

function reviewCounts() {
  const counts = { approved: 0, pending: 0, needs_review: 0, rejected: 0 };
  for (const r of state.inventory) {
    if (counts[r.review_status] !== undefined) counts[r.review_status]++;
  }
  counts.pendingTotal = counts.pending + counts.needs_review;
  return counts;
}
function pendingCount() { return reviewCounts().pendingTotal; }
function exportFilename(ext) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `inventory${state.includePending ? "-draft" : ""}-${date}.${ext}`;
}
function canExport() {
  if (!Audit.can(state.role, "export")) return false;
  if (!reportItems().length) return false;
  // Final report only after review; pending items need draft mode.
  if (pendingCount() > 0 && !state.includePending) return false;
  return true;
}
function renderReportState() {
  const counts = reviewCounts();
  const items = reportItems().length;
  const hint = $("report-hint");
  if (hint) {
    let text, ready = false;
    if (!Audit.can(state.role, "export")) {
      text = "This role cannot export reports. Switch role in the header if required.";
    } else if (!state.inventory.length) {
      text = "No inventory yet. Add captures, run inventory, then complete review & approval.";
    } else if (counts.pendingTotal > 0 && !state.includePending) {
      text = `${plural(counts.pendingTotal, "item")} pending review. ` +
        "Complete review & approval (step 4) for the final report, " +
        "or tick Draft report to export now with pending items marked draft.";
    } else if (!items) {
      text = "No approved items yet. Approve items in review & approval (step 4) first.";
    } else if (state.includePending && counts.pendingTotal > 0) {
      text = `Draft report: ${plural(items, "item")} including ` +
        `${plural(counts.pendingTotal, "pending item")}. File is marked draft.`;
      ready = true;
    } else {
      text = `Ready: ${plural(items, "approved item")} in the final report.`;
      ready = true;
    }
    hint.textContent = text;
    hint.classList.toggle("ready", ready);
  }
  const summary = $("report-summary");
  if (summary) {
    summary.innerHTML = [
      `<span class="chip"><strong>${counts.approved}</strong> approved</span>`,
      `<span class="chip${counts.pendingTotal ? " warn" : ""}"><strong>${counts.pendingTotal}</strong> pending review</span>`,
      `<span class="chip"><strong>${counts.rejected}</strong> rejected</span>`,
      `<span class="chip"><strong>${items}</strong> in ${state.includePending ? "draft " : ""}report</span>`,
    ].join("");
  }
  const invPending = $("inventory-pending");
  if (invPending) {
    invPending.textContent = counts.pendingTotal
      ? `${plural(counts.pendingTotal, "item")} pending review`
      : (counts.approved ? "Review complete" : "");
  }
  const enabled = canExport();
  for (const id of ["export-excel", "export-csv", "export-json"]) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
  const trainingBtn = $("export-training");
  if (trainingBtn) {
    const t = trainingExportSummary();
    trainingBtn.disabled = !Audit.can(state.role, "export") || !t.approved;
    const tStatus = $("training-status");
    if (tStatus) {
      tStatus.textContent = !Audit.can(state.role, "export")
        ? "This role cannot export training data."
        : !t.approved
          ? "No approved items yet. Approved and corrected items become training labels."
          : `${plural(t.exportable, "approved item")} ready as training labels` +
            ` (${t.corrected} corrected)` +
            (t.skipped ? `; ${plural(t.skipped, "approved item")} cannot be labelled (image or box missing)` : "") +
            (t.pending ? `; ${plural(t.pending, "pending item")} excluded` : "") + ".";
      tStatus.className = "status";
    }
  }
}

function renderInventory() {
  const filter = $("filter-review").value;
  const rows = state.inventory.filter((r) =>
    !filter || r.review_status === filter || r.category === filter);
  $("inventory-table").querySelector("tbody").innerHTML = rows.map((r) => {
    const idx = state.inventory.indexOf(r);
    const conf = r.confidence == null ? "?" : Number(r.confidence).toFixed(2);
    const pillClass = { needs_review: "review", approved: "approved",
      rejected: "rejected", pending: "pending" }[r.review_status] || "pending";
    const statusPill = `<span class="pill ${pillClass}">${
      statusLabel(r.review_status).toLowerCase()}</span>`;
    const canReview = Audit.can(state.role, "review");
    return `<tr class="${r.review_status === "needs_review" ? "needs-review" : ""}">
      <td>${esc(r.site)}</td><td>${esc(r.room)}</td><td>${esc(r.row)}</td>
      <td>${esc(r.rack)}</td><td>${esc(r.view)}</td>
      <td><strong>${esc(r.class)}</strong></td>
      <td><span class="pill ${esc(r.category)}">${esc(r.category)}</span></td>
      <td>${r.u_position ? "U" + r.u_position : "-"}</td>
      <td>${conf}</td><td>${statusPill}</td><td>${esc(r.source_image)}</td>
      <td class="row-actions">
        ${canReview && r.review_status !== "approved"
          ? `<button class="btn btn-small" data-approve="${idx}">Approve</button>` : ""}
        ${canReview
          ? `<button class="btn btn-small btn-ghost" data-edit="${idx}">Edit</button>` : ""}
        ${canReview && r.review_status !== "rejected"
          ? `<button class="btn btn-small btn-ghost" data-reject="${idx}">Reject</button>` : ""}
        ${canReview
          ? `<button class="btn btn-small btn-ghost" data-remove="${idx}">Remove</button>` : ""}
      </td></tr>`;
  }).join("");
  $("empty-state").style.display = state.inventory.length ? "none" : "block";

  const byClass = {};
  let review = 0;
  for (const r of state.inventory) {
    byClass[r.class] = (byClass[r.class] || 0) + 1;
    if (r.review_status === "needs_review") review++;
  }
  const counts = reviewCounts();
  const chips = [`<span class="chip"><strong>${state.inventory.length}</strong> items</span>`,
    `<span class="chip"><strong>${counts.approved}</strong> approved</span>`,
    `<span class="chip${counts.pendingTotal ? " warn" : ""}"><strong>${counts.pendingTotal}</strong> pending</span>`];
  if (review) chips.push(`<span class="chip warn"><strong>${review}</strong> need review</span>`);
  for (const [name, count] of Object.entries(byClass).sort((a, b) => b[1] - a[1])) {
    chips.push(`<span class="chip">${esc(name)}: <strong>${count}</strong></span>`);
  }
  $("summary").innerHTML = chips.join("");
  renderReviewSummary();
  renderReportState();
  refreshSerialTargets();
  refreshTwin();
}
function renderReviewSummary() {
  const el = $("review-summary");
  if (!el) return;
  const counts = reviewCounts();
  el.innerHTML = [
    `<span class="chip"><strong>${counts.approved}</strong> approved (saved)</span>`,
    `<span class="chip"><strong>${counts.pending + counts.needs_review}</strong> pending</span>`,
    `<span class="chip warn"><strong>${counts.needs_review}</strong> need review</span>`,
    `<span class="chip"><strong>${counts.rejected}</strong> rejected</span>`,
  ].join("");
}
function refreshSerialTargets() {
  const sel = $("serial-target");
  if (!sel) return;
  const current = sel.value;
  sel.innerHTML = '<option value="">Next capture tags</option>' +
    state.inventory.map((r, i) =>
      `<option value="${i}">${esc(r.class)} ${esc(r.rack || "")} ${
        r.u_position ? "U" + r.u_position : ""} (${esc(statusLabel(r.review_status))})</option>`).join("");
  sel.value = current;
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
  "Battery string", "UPS"];

function inventorySummary() {
  const counts = {};
  let review = 0;
  for (const r of reportItems()) {
    counts[r.class] = (counts[r.class] || 0) + 1;
    if (r.review_status === "needs_review") review++;
  }
  const types = [...EQUIPMENT_TYPES,
    ...Object.keys(counts).filter((t) => !EQUIPMENT_TYPES.includes(t)).sort()];
  return { counts, types, review, total: reportItems().length };
}

function faceFromView(view) {
  if (!view || view === "mixed") return "Mixed";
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
    approved: "Approved", confirmed: "Approved",
    rejected: "Rejected" }[status] || String(status || "");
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
    device_id: (state.config?.labelling?.device_id_prefix || "DEV-") +
      String(index + 1).padStart(4, "0"),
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
  return reportItems().map((r, i) => {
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
  for (const r of reportItems()) {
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
  for (const r of reportItems()) {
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
  for (const r of reportItems()) {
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
  for (const r of reportItems()) {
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
  for (const r of reportItems()) {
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
  window.__lastDownload = { filename, blob };
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function guardExport() {
  if (canExport()) return true;
  renderReportState();
  setStatus("report-status",
    pendingCount() > 0 && !state.includePending
      ? `${plural(pendingCount(), "item")} pending review. Complete review & approval, or tick Draft report.`
      : "Nothing to export yet, or this role cannot export reports.", "error");
  const card = $("report-card");
  if (card?.scrollIntoView) card.scrollIntoView({ behavior: "smooth" });
  return false;
}
function exportCsv() {
  if (!guardExport()) return;
  const cell = (v, key) => {
    const text = key === "ai_confidence" && typeof v === "number"
      ? v.toFixed(2) : String(v ?? "");
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [DEVICE_HEADERS.map((h) => cell(h)).join(",")].concat(
    deviceRows().map((row) =>
      row.map((v, i) => cell(v, DEVICE_KEYS[i])).join(",")));
  download(exportFilename("csv"),
    lines.join("\n"), "text/csv");
}
function exportJson() {
  if (!guardExport()) return;
  const s = inventorySummary();
  download(exportFilename("json"),
    JSON.stringify({
    generated_at: new Date().toISOString(),
    summary: { total_items: s.total, needs_review: s.review,
      by_equipment_type: Object.fromEntries(
        s.types.map((t) => [t, s.counts[t] || 0])) },
    draft: state.includePending,
    devices: reportItems().map((r, i) => deviceRecord(r, i)),
    space_and_capacity: spaceCapacity(),
    cabling: cabling(),
    anomalies: anomalies(),
    discrepancies: discrepancyData(),
    kpis: kpiData(),
    items: reportItems().map((r, i) => ({ ...r, ...deviceRecord(r, i) })),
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
function zipStore(files, type =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameB = enc.encode(name);
    const data = content instanceof Uint8Array ? content : enc.encode(content);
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
    { type });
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
/* Discrepancies vs customer baseline + accuracy KPIs. */
const DISCREPANCY_HEADERS = ["Category", "Room", "Rack", "Device type",
  "Serial", "Asset tag", "Hostname", "Audit U", "Baseline U", "Detail"];
function discrepancyData() {
  if (!state.baseline.length) {
    return { rows: [], counts: { matched: 0, missing: 0, extra: 0,
      moved: 0, mismatch: 0 }, baseline_items: 0 };
  }
  const result = Audit.discrepancies(auditRecords(), state.baseline);
  return { ...result, baseline_items: state.baseline.length };
}
function discrepancyRows() {
  return discrepancyData().rows.map((r) => [r.category, r.room, r.rack,
    r.device_type, r.serial, r.asset_tag, r.hostname, r.audit_u,
    r.baseline_u, r.detail]);
}
function kpiData() {
  const items = reportItems();
  const rooms = new Set(items.map((r) => r.room || ""));
  const racks = new Set(items.map((r) =>
    [r.room || "", r.rack || ""].join("\u0000")));
  const space = spaceCapacity();
  const totalU = space.reduce((n, r) => n + r.total_u, 0);
  const usedU = space.reduce((n, r) => n + r.u_used, 0);
  const cab = cabling();
  const active = cab.reduce((n, r) => n + r.active_devices, 0);
  const legible = cab.reduce((n, r) => n + r.with_legible_label, 0);
  const anoms = anomalies();
  const acc = state.manual.length
    ? Audit.accuracy(auditRecords(), state.manual) : null;
  const disc = discrepancyData();
  const recommendations = [];
  for (const room of space) {
    if (room.racks_over_80 > 0) recommendations.push(
      `${room.room || "Room"}: ${room.racks_over_80} rack(s) over 80% occupied; plan capacity relief.`);
    if (room.racks_under_25 > 0) recommendations.push(
      `${room.room || "Room"}: ${room.racks_under_25} rack(s) under 25% occupied; review consolidation or record as available capacity.`);
  }
  if (active && legible / active < 0.8) recommendations.push(
    `Labelling: ${legible} of ${active} active devices have a legible label; fit asset labels and re-photograph serials.`);
  recommendations.push(
    "Cabling quality: not assessed by the current model; assess on site or supply labelled cabling photos for training.");
  const weak = ["PDU", "Battery string"].filter((t) =>
    items.some((r) => r.class === t));
  if (weak.length) recommendations.push(
    `${weak.join(" and ")} detection is weak on public data; verify manually and supply labelled site photos.`);
  if (disc.baseline_items && (disc.counts.missing || disc.counts.extra)) {
    recommendations.push(
      `Baseline: ${disc.counts.missing} missing and ${disc.counts.extra} extra item(s) against the customer baseline; reconcile before DCIM update.`);
  }
  if (!acc) recommendations.push(
    "Accuracy: import a manual-check file to measure per-field accuracy for this audit.");
  const twin = twinSummaryData();
  return {
    twin,
    coverage: { rooms: rooms.size, racks: racks.size,
      devices: items.length, draft: state.includePending },
    occupancy_percent: totalU ? round1(usedU / totalU * 100) : 0,
    labelled_percent: active ? round1(legible / active * 100) : "",
    anomalies: anoms.length,
    discrepancies: disc.counts,
    accuracy: acc,
    recommendations,
  };
}
function kpiRows() {
  const k = kpiData();
  const rows = [["Metric", "Value"],
    ["Report status", k.coverage.draft ? "Draft (includes pending)" : "Approved inventory"],
    ["Rooms audited", k.coverage.rooms],
    ["Racks audited", k.coverage.racks],
    ["Devices in report", k.coverage.devices],
    ["Occupancy %", k.occupancy_percent],
    ["Labelled % (active devices)", k.labelled_percent],
    ["Anomalies", k.anomalies],
    [], ["3D Digital Twin summary", "Count"],
    ["Twin rooms", k.twin.rooms],
    ["Twin rows", k.twin.rows],
    ["Twin assets", k.twin.assets],
    ["Twin rack cabinets", k.twin.byKind.rack || 0],
    ["Twin battery string racks", k.twin.byKind.battery || 0],
    ["Twin UPS cabinets", k.twin.byKind.ups || 0],
    ["Twin HVAC units", k.twin.byKind.hvac || 0],
    ["Twin power cabinets", k.twin.byKind.power || 0],
    ["Twin devices", k.twin.devices],
    ["Twin mean rack occupancy %", k.twin.occupancy ?? ""],
    ["Twin pending review", k.twin.pending],
    ["Twin anomalies flagged", k.twin.anomalies],
    ["Baseline matched", k.discrepancies.matched],
    ["Baseline missing in audit", k.discrepancies.missing],
    ["Baseline extra in audit", k.discrepancies.extra],
    ["Baseline moved", k.discrepancies.moved],
    ["Baseline field mismatches", k.discrepancies.mismatch],
    [], ["Accuracy vs manual check", "Compared", "Correct", "Accuracy %"]];
  if (k.accuracy) {
    for (const f of k.accuracy.per_field) {
      rows.push([f.field, f.compared, f.correct, f.accuracy_percent]);
    }
    rows.push(["Overall", "", "", k.accuracy.overall_percent]);
    rows.push(["Matched sample size", k.accuracy.sample_size]);
  } else {
    rows.push(["No manual check imported", "", "", ""]);
  }
  rows.push([], ["Recommendations"]);
  for (const rec of k.recommendations) rows.push([rec]);
  return rows;
}

function exportExcel() {
  if (!guardExport()) return;
  const s = inventorySummary();
  const summaryRows = [["Device type", "Count"],
    ...(state.includePending
      ? [["Report status", "Draft (includes pending)"]] : []),
    ...s.types.map((t) => [t, s.counts[t] || 0]),
    ["Total items", s.total], ["Needs review", s.review],
    [], ["3D Digital Twin", "Count"],
    ["Rooms", twinSummaryData().rooms],
    ["Rows", twinSummaryData().rows],
    ["Assets", twinSummaryData().assets],
    ["Rack cabinets", twinSummaryData().byKind.rack || 0],
    ["Battery string racks", twinSummaryData().byKind.battery || 0],
    ["UPS cabinets", twinSummaryData().byKind.ups || 0],
    ["HVAC units", twinSummaryData().byKind.hvac || 0],
    ["Mean rack occupancy %", twinSummaryData().occupancy ?? ""]];
  const sheets = [
    { name: "Summary", rows: summaryRows, widths: [28, 12] },
    { name: "Devices", rows: [DEVICE_HEADERS, ...deviceRows()],
      widths: [18, 12, 10, 10, 12, 14, 10, 10, 10, 20, 16, 18, 20, 14, 20,
        24, 26, 14, 14, 13], formats: { 17: 2 } },
    { name: "Space and capacity", rows: [SPACE_HEADERS, ...spaceRows()],
      widths: [20, 12, 10, 10, 10, 12, 12, 16, 15, 20, 34, 34],
      formats: { 5: 3, 10: 3, 11: 3 } },
    { name: "Cabling", rows: [CABLING_HEADERS, ...cablingRows()],
      widths: [20, 24, 14, 10, 18, 24, 28, 15, 18, 12, 18],
      formats: { 9: 3 } },
    { name: "Anomalies", rows: [ANOMALY_HEADERS, ...anomalyRows()],
      widths: [20, 24, 14, 12, 28, 12, 52, 12, 12, 52, 26] },
    { name: "Discrepancies",
      rows: [DISCREPANCY_HEADERS, ...discrepancyRows()],
      widths: [18, 18, 14, 20, 20, 16, 20, 10, 12, 64] },
    { name: "KPIs", rows: kpiRows(), widths: [44, 16, 16, 16] },
  ];
  const contentTypes = sheets.map((_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  const workbookSheets = sheets.map((sheet, i) =>
    `<sheet name="${xmlEsc(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("");
  const rels = sheets.map((_, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  const files = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${contentTypes}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`],
    ["xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.0"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ...sheets.map((sheet, i) => [`xl/worksheets/sheet${i + 1}.xml`,
      sheetXml(sheet.rows, sheet.widths, sheet.formats || {})]),
  ];
  download(exportFilename("xlsx"),
    zipStore(files));
}

/* ---------------- training-data feedback export ----------------
   Approved/corrected detections become human labels for the next
   training round. No automatic labelling: only items a reviewer
   approved (including edits) are labelled, pending items are
   excluded, and images leave the device only in this explicit
   export. Rejected items are listed in the manifest as hard
   negatives and, on request, included as empty-label images. */
function isCorrected(r) {
  return Boolean(r.corrected) ||
    (r.original_class !== undefined && r.original_class !== r.class) ||
    (r.original_u_position !== undefined &&
      r.original_u_position !== r.u_position) ||
    (r.original_u_height !== undefined &&
      r.original_u_height !== r.u_height);
}
function captureForRow(r) {
  return state.captures.find((c) => String(c.id) === String(r.capture_id)) ||
    state.captures.find((c) => c.name === r.source_image) || null;
}
function trainingRowIssue(r) {
  if (!EQUIPMENT_TYPES.includes(r.class)) {
    return `class "${r.class}" is not one of the 11 trained classes`;
  }
  if (![r.bbox_x, r.bbox_y, r.bbox_width, r.bbox_height]
      .every((v) => Number.isFinite(v)) || r.bbox_width <= 0 ||
      r.bbox_height <= 0) {
    return "no detection box recorded";
  }
  const cap = captureForRow(r);
  if (!cap || !cap.dataUrl) {
    return "source image no longer in the capture queue (cleared or restored session)";
  }
  if (!(cap.width || r.image_width) || !(cap.height || r.image_height)) {
    return "source image dimensions unknown";
  }
  return "";
}
function trainingExportSummary() {
  const approved = state.inventory.filter(
    (r) => r.review_status === "approved");
  const exportable = approved.filter((r) => !trainingRowIssue(r));
  return {
    approved: approved.length,
    corrected: approved.filter(isCorrected).length,
    exportable: exportable.length,
    skipped: approved.length - exportable.length,
    rejected: state.inventory.filter(
      (r) => r.review_status === "rejected").length,
    pending: pendingCount(),
  };
}
function yoloLabelLine(r, cap) {
  const imgW = cap.width || r.image_width;
  const imgH = cap.height || r.image_height;
  let { bbox_x: cx, bbox_y: cy, bbox_width: w, bbox_height: h } = r;
  // Reflect a corrected U position/height in the box geometry where
  // the original estimate is known: shift/scale vertically in
  // proportion to rack height. Type corrections change the class index.
  const rackU = r.rack_height || 42;
  if (Number.isFinite(r.original_u_height) && r.original_u_height > 0 &&
      Number.isFinite(r.u_height) && r.u_height !== r.original_u_height) {
    h = h * r.u_height / r.original_u_height;
  }
  if (Number.isFinite(r.original_u_position) &&
      Number.isFinite(r.u_position) &&
      r.u_position !== r.original_u_position) {
    cy -= (r.u_position - r.original_u_position) / rackU * imgH;
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  const x1 = clamp01((cx - w / 2) / imgW), x2 = clamp01((cx + w / 2) / imgW);
  const y1 = clamp01((cy - h / 2) / imgH), y2 = clamp01((cy + h / 2) / imgH);
  if (x2 - x1 <= 0 || y2 - y1 <= 0) return null;
  const f = (v) => v.toFixed(6);
  return `${EQUIPMENT_TYPES.indexOf(r.class)} ${f((x1 + x2) / 2)} ` +
    `${f((y1 + y2) / 2)} ${f(x2 - x1)} ${f(y2 - y1)}`;
}
async function captureImageBytes(cap) {
  const url = cap.dataUrl || "";
  const m = url.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (m) {
    const mime = m[1] || "image/jpeg";
    let bytes;
    if (m[2]) {
      const bin = atob(m[3].replace(/\s/g, ""));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
    }
    return { bytes, mime };
  }
  const res = await fetch(url); // blob: URL for a local capture
  const blob = await res.blob();
  return { bytes: new Uint8Array(await blob.arrayBuffer()),
    mime: blob.type || "image/jpeg" };
}
function trainingImageName(cap, mime, used) {
  const extByMime = { "image/jpeg": ".jpg", "image/png": ".png",
    "image/webp": ".webp", "image/gif": ".gif", "image/bmp": ".bmp" };
  let stem = String(cap.name || "capture")
    .replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "capture";
  stem = `${cap.id}-${stem}`;
  let name = stem + (extByMime[mime] ||
    (String(cap.name).match(/\.[A-Za-z0-9]+$/) || [".jpg"])[0].toLowerCase());
  let n = 2;
  while (used.has(name)) name = `${stem}-${n++}${name.slice(stem.length)}`;
  used.add(name);
  return name;
}
async function buildTrainingDataExport(opts = {}) {
  const includeRejected = Boolean(opts.includeRejected);
  const approved = state.inventory.filter(
    (r) => r.review_status === "approved");
  const rejected = state.inventory.filter(
    (r) => r.review_status === "rejected");
  const byCapture = new Map(); // capture -> {labels:[], items:[]}
  const skipped = [];
  const countsPerClass = Object.fromEntries(
    EQUIPMENT_TYPES.map((t) => [t, 0]));
  let corrected = 0;
  for (const r of approved) {
    const issue = trainingRowIssue(r);
    if (issue) {
      skipped.push({ class: r.class, source_image: r.source_image || "",
        capture_id: r.capture_id ?? "", reason: issue });
      continue;
    }
    const cap = captureForRow(r);
    const line = yoloLabelLine(r, cap);
    if (!line) {
      skipped.push({ class: r.class, source_image: r.source_image || "",
        capture_id: r.capture_id ?? "",
        reason: "detection box falls outside the image" });
      continue;
    }
    if (!byCapture.has(cap)) byCapture.set(cap, { labels: [], items: [] });
    const entry = byCapture.get(cap);
    entry.labels.push(line);
    const wasCorrected = isCorrected(r);
    if (wasCorrected) corrected++;
    countsPerClass[r.class]++;
    entry.items.push({
      class: r.class, class_index: EQUIPMENT_TYPES.indexOf(r.class),
      confidence: r.confidence ?? null, corrected: wasCorrected,
      original_class: r.original_class ?? r.class,
      u_position: r.u_position ?? null, u_height: r.u_height ?? null,
      original_u_position: r.original_u_position ?? r.u_position ?? null,
      vendor: r.vendor || "", model: r.model || "",
      serial: serialAndLabels(r).serial,
    });
  }
  const hardNegatives = rejected.map((r) => ({
    class: r.class, confidence: r.confidence ?? null,
    source_image: r.source_image || "", capture_id: r.capture_id ?? "",
    room: r.room || "", rack: r.rack || "", view: r.view || "",
    u_position: r.u_position ?? null,
    bbox: [r.bbox_x, r.bbox_y, r.bbox_width, r.bbox_height]
      .every((v) => Number.isFinite(v))
      ? { x: r.bbox_x, y: r.bbox_y, width: r.bbox_width,
          height: r.bbox_height } : null,
  }));
  if (includeRejected) {
    for (const r of rejected) {
      const cap = captureForRow(r);
      if (cap && cap.dataUrl && !byCapture.has(cap)) {
        byCapture.set(cap, { labels: [], items: [] });
      }
    }
  }
  const files = [], images = [], usedNames = new Set();
  for (const [cap, entry] of byCapture) {
    const { bytes, mime } = await captureImageBytes(cap);
    const name = trainingImageName(cap, mime, usedNames);
    const stem = name.replace(/\.[^.]*$/, "");
    files.push([`images/${name}`, bytes]);
    files.push([`labels/${stem}.txt`,
      entry.labels.length ? entry.labels.join("\n") + "\n" : ""]);
    images.push({
      file: `images/${name}`, label_file: `labels/${stem}.txt`,
      source_image: cap.name, capture_id: cap.id,
      width: cap.width || null, height: cap.height || null,
      tags: cap.tags || {}, labels: entry.items.length,
      hard_negative: entry.labels.length === 0,
      items: entry.items,
    });
  }
  const manifest = {
    generated_at: new Date().toISOString(),
    purpose: "Human-labelled correction feedback for the next training round. Approved/corrected items only; pending items excluded; no automatic labelling.",
    model: {
      engine: state.engine,
      name: CFG.selfHosted?.modelUrl || "assets/model/dcia-yolo11n.onnx",
      classes: EQUIPMENT_TYPES,
      confidence_threshold: CFG.selfHosted?.confidenceThreshold ?? 0.25,
      review_threshold: parseFloat($("review-threshold")?.value) || 0.5,
    },
    include_rejected_as_hard_negatives: includeRejected,
    counts: {
      images: images.length,
      labelled_images: images.filter((i) => i.labels > 0).length,
      hard_negative_images: images.filter((i) => i.hard_negative).length,
      labels: Object.values(countsPerClass).reduce((a, b) => a + b, 0),
      approved_items: approved.length,
      corrected_items: corrected,
      rejected_items: rejected.length,
      pending_items_excluded: pendingCount(),
      skipped_approved_items: skipped.length,
      per_class: countsPerClass,
    },
    images,
    rejected_hard_negatives: hardNegatives,
    skipped_approved_items: skipped,
  };
  const dataYaml = [
    "# Correction feedback export. Split before training:",
    "#   python selfhosted/ingest_feedback.py <this-zip>",
    "path: .",
    "train: images",
    "val: images",
    "names:",
    ...EQUIPMENT_TYPES.map((t, i) => `  ${i}: ${JSON.stringify(t)}`),
    "",
  ].join("\n");
  const readme = [
    "Training data: correction feedback export",
    "=========================================",
    "",
    "Contents",
    "  images/        Capture images with approved or corrected items.",
    "  labels/        One YOLO label file per image: class cx cy w h,",
    "                 normalised to [0, 1], class order as in data.yaml.",
    "  data.yaml      Class names (11 trained classes, fixed order).",
    "  manifest.json  Counts per class, approved vs corrected totals,",
    "                 source capture tags, model and thresholds,",
    "                 rejected items as hard negatives, skipped items.",
    "",
    "How the labels were made",
    "  Every label is a detection a reviewer approved in the tool,",
    "  including edits to type or U position. Pending items are",
    "  excluded. Nothing was labelled automatically.",
    "  Rejected items are listed in manifest.json under",
    "  rejected_hard_negatives. If the hard-negative option was",
    "  selected, images whose only reviewed items were rejected are",
    "  included with an empty label file, so the model learns those",
    "  detections were wrong.",
    "",
    "Use in the next training round",
    "  1. Ingest and split (train/val):",
    "       python selfhosted/ingest_feedback.py <this-zip>",
    "     This writes training-data/feedback/ with images/train,",
    "     images/val, labels/train, labels/val and data.yaml.",
    "  2. Merge with the existing dataset or train from the current",
    "     weights; keep a held-out validation set that was not used",
    "     for training, and compare per-class AP before shipping.",
    "  3. Do not train and validate on the same images: data.yaml in",
    "     this zip points both at images/ only as a placeholder until",
    "     the ingest script makes the split.",
    "",
    "Notes",
    "  Approved items whose source image had been cleared from the",
    "  capture queue, or whose class is outside the 11 trained",
    "  classes, are listed under skipped_approved_items in",
    "  manifest.json and are not in this zip. Export before clearing",
    "  captures to keep every approved item.",
    "",
  ].join("\n");
  files.push(["data.yaml", dataYaml]);
  files.push(["manifest.json", JSON.stringify(manifest, null, 2)]);
  files.push(["README.txt", readme]);
  return { files, manifest,
    blob: zipStore(files, "application/zip") };
}
async function exportTrainingData() {
  const status = (msg, kind) => setStatus("training-status", msg, kind);
  if (!Audit.can(state.role, "export")) {
    status("This role cannot export training data. Switch role in the header if required.", "error");
    return false;
  }
  const summary = trainingExportSummary();
  if (!summary.approved) {
    status("No approved items yet. Approve or correct items in review & approval (step 4) first; pending items are not exported.", "error");
    return false;
  }
  if (!summary.exportable) {
    status(`${plural(summary.approved, "approved item")}, but none can be labelled: source images or detection boxes are missing (see manifest rules). Export before clearing captures.`, "error");
    return false;
  }
  const includeRejected = Boolean($("training-include-rejected")?.checked);
  try {
    const { blob, manifest } = await buildTrainingDataExport(
      { includeRejected });
    const date = exportFilename("zip").slice(10, 20);
    download(`training-data-${date}.zip`, blob);
    const c = manifest.counts;
    status(`Training data exported: ${plural(c.images, "image")}, ` +
      `${plural(c.labels, "label")} (${c.corrected_items} corrected), ` +
      `${plural(c.pending_items_excluded, "pending item")} excluded` +
      (c.skipped_approved_items
        ? `, ${plural(c.skipped_approved_items, "approved item")} skipped (listed in manifest.json)` : "") +
      ".", "ok");
    return true;
  } catch (err) {
    status("Training data export failed: " + (err.message || err), "error");
    return false;
  }
}

/* ---------------- sample data (clearly labelled) ---------------- */
function loadSample() {
  // Explicit sample load replaces any unresumed saved session offer.
  if (state.savedSession) { state.savedSession = null; renderResumeBanner(); }
  if (state.inventory.some((r) => String(r.site || "").startsWith("SAMPLE"))) {
    setStatus("run-status",
      "Sample data is already loaded. Clear inventory or reset session to load it again.", "error");
    return;
  }
  // [type, category, confidence, U, heightU, room, rack, vendor, model, serial]
  const sample = [
    ["Rack cabinet", "passive", 0.97, null, 1, "Sample Hall", "A-01", "", "", ""],
    ["Patch panel", "active", 0.79, 42, 1, "Sample Hall", "A-01", "SampleCo", "PP-24", "PP24001"],
    ["Network switch", "active", 0.91, 40, 1, "Sample Hall", "A-01", "Cisco", "C9300", "FOC2401A"],
    ["Server", "active", 0.88, 36, 2, "Sample Hall", "A-01", "Dell", "R750", "DL75001"],
    ["Server", "active", 0.42, 22, 2, "Sample Hall", "A-01", "", "", ""],
    ["Blanking panel", "passive", 0.83, 12, 2, "Sample Hall", "A-01", "", "", ""],
    ["PDU", "active", 0.76, 4, 1, "Sample Hall", "A-01", "APC", "AP8841", "PDU8841"],
    ["Network switch", "active", 0.93, 41, 1, "Sample Hall", "A-02", "Cisco", "C9300", "FOC2402B"],
    ["Router", "active", 0.9, 38, 2, "Sample Hall", "A-02", "Cisco", "ASR1001", "ASR10011"],
    ["Firewall", "active", 0.87, 35, 1, "Sample Hall", "A-02", "Palo Alto", "PA-3220", "PA322001"],
    ["Server", "active", 0.85, 30, 2, "Sample Hall", "A-02", "HPE", "DL380", "HPE38001"],
    ["Empty rack space", "passive", 0.8, 10, 12, "Sample Hall", "A-02", "", "", ""],
    ["Server", "active", 0.89, 39, 2, "Power Room", "B-01", "Dell", "R650", "DL65001"],
    ["Battery string", "active", 0.71, 6, 3, "Power Room", "B-01", "", "", ""],
    ["HVAC unit", "passive", 0.9, null, 1, "Power Room", "HVAC-01", "Vertiv", "Liebert", "HVAC001"],
    ["Server", "active", 0.9, 34, 2, "Sample Hall", "A-03", "Dell", "R750", "DL75003"],
    ["Network switch", "active", 0.92, 41, 1, "Sample Hall", "A-03", "Cisco", "C9300", "FOC2403C"],
    ["Storage array", "active", 0.86, 24, 4, "Sample Hall", "A-03", "Dell", "PowerStore", "PS50001"],
    ["Server", "active", 0.88, 30, 2, "Sample Hall", "B-01", "HPE", "DL380", "HPE38002"],
    ["Router", "active", 0.89, 38, 2, "Sample Hall", "B-01", "Cisco", "ASR1001", "ASR10012"],
    ["Battery string", "active", 0.68, null, 3, "Power Room", "BAT-01", "EnerSys", "PowerSafe", "BAT001"],
    ["Battery string", "active", 0.64, null, 3, "Power Room", "BAT-01", "EnerSys", "PowerSafe", "BAT002"],
    ["Battery string", "active", 0.61, null, 3, "Power Room", "BAT-02", "FIAMM", "12FLB700P", "BAT003"],
    ["UPS", "active", 0.9, null, 3, "Power Room", "UPS-01", "Eaton", "93PM", "UPS93001"],
    ["UPS", "active", 0.87, 3, 3, "Sample Hall", "A-01", "Eaton", "5PX", "UPS5PX01"],
    ["HVAC unit", "passive", 0.92, null, 1, "Sample Hall", "HVAC-02", "Vertiv", "Liebert", "HVAC002"],
    ["Power distribution panel", "active", 0.84, null, 3, "Power Room", "PWR-01", "Schneider", "PDU panel", "PWR001"],
  ];
  for (const [name, category, confidence, u, h, room, rack, vendor, model, serial] of sample) {
    state.inventory.push({
      site: "SAMPLE Site (sample data)", room,
      row: /^(BAT|UPS|PWR)-/.test(rack) ? "Power"
        : rack.startsWith("HVAC-") ? "Cooling" : rack[0],
      rack, view: name === "HVAC unit" ? "hvac"
        : ["Battery string", "UPS", "Power distribution panel"].includes(name) ? "power" : "front",
      class: name, category, confidence, u_position: u, u_height: h,
      vendor, model, asset_tag: serial ? "AT-" + serial : "", hostname: "",
      room_area: room === "Sample Hall" ? 120 : 60, rack_height: 42,
      serial, label_text: "", serial_text: serial,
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
  updateCaptureControls();
  setStatus("run-status", "Sample data loaded. 3 sample captures queued.", "ok");
}


/* ---------------- platform: roles, configuration, twin ---------------- */
function applyRole() {
  const role = state.role;
  $("role-select").value = role;
  const gate = (id, action) => {
    const el = $(id);
    if (el) el.disabled = !Audit.can(role, action);
  };
  gate("bulk-approve", "review");
  gate("reset-session", "capture");
  gate("reset-session-report", "capture");
  gate("clear-inventory", "review");
  gate("export-project", "export");
  gate("export-training", "export");
  gate("cfg-save", "configure");
  gate("manual-from-approved", "baseline");
  document.querySelectorAll("#catalogue-table input, #catalogue-table select")
    .forEach((el) => { el.disabled = !Audit.can(role, "configure"); });
  ["cfg-device-prefix", "cfg-asset-pattern", "cfg-naming"]
    .forEach((id) => { $(id).disabled = !Audit.can(role, "configure"); });
  renderCaptures();
  renderInventory();
}
function renderCatalogue() {
  const tbody = $("catalogue-table").querySelector("tbody");
  tbody.innerHTML = Object.entries(state.config.catalogue).map(([type, c]) =>
    `<tr data-type="${esc(type)}"><td><strong>${esc(type)}</strong></td>
     <td><select data-field="category">
       <option ${c.category === "active" ? "selected" : ""}>active</option>
       <option ${c.category === "passive" ? "selected" : ""}>passive</option>
     </select></td>
     <td><input type="number" min="1" max="20" data-field="default_height_u" value="${c.default_height_u}"></td>
     <td><input type="color" data-field="color" value="${esc(c.color)}"></td></tr>`).join("");
  $("cfg-device-prefix").value = state.config.labelling.device_id_prefix;
  $("cfg-asset-pattern").value = state.config.labelling.asset_tag_pattern;
  $("cfg-naming").value = state.config.labelling.room_pattern || "";
}
function savePlatformConfig() {
  if (!Audit.can(state.role, "configure")) return;
  document.querySelectorAll("#catalogue-table tbody tr").forEach((tr) => {
    const type = tr.dataset.type;
    tr.querySelectorAll("[data-field]").forEach((el) => {
      const field = el.dataset.field;
      state.config.catalogue[type][field] = field === "default_height_u"
        ? Math.max(1, parseInt(el.value, 10) || 1) : el.value;
    });
  });
  state.config.labelling.device_id_prefix =
    $("cfg-device-prefix").value.trim() || "DEV-";
  state.config.labelling.asset_tag_pattern =
    $("cfg-asset-pattern").value.trim();
  state.config.labelling.room_pattern = $("cfg-naming").value.trim();
  Audit.saveConfig(state.config);
  setStatus("cfg-status", "Configuration saved on this device.", "ok");
  refreshTwin();
}
function twinScene(includePending) {
  const records = auditRecords(includePending);
  const captures = [...state.captures, ...state.twinCaptures];
  return { records,
    scene: Twin3D.buildScene(records, captures, state.config?.catalogue) };
}
function twinSummaryData() {
  if (!window.Twin3D) return { rooms: 0, rows: 0, assets: 0, byKind: {},
    devices: 0, occupancy: null, pending: 0, anomalies: 0 };
  return twinScene(state.includePending).scene.summary;
}
function refreshTwin() {
  const canvas = $("twin-canvas");
  if (!canvas || !window.Twin3D) return;
  if (!state.twin) state.twin = new Twin3D.Twin(canvas, showTwinDetails);
  const includePending = $("twin-draft")?.checked;
  const { records, scene } = twinScene(includePending);
  state.twin.setData(scene);
  // Elevation row choices follow the scene.
  const rowSel = $("twin-elevation-row");
  if (rowSel) {
    const current = rowSel.value;
    const rows = scene.rooms.flatMap((room) =>
      room.rowList.map((row) => `${room.name}|${row.name}`));
    rowSel.innerHTML = '<option value="">All rows</option>' + rows.map((r) =>
      `<option value="${esc(r)}">${esc(r.replace("|", " · Row "))}</option>`).join("");
    rowSel.value = rows.includes(current) ? current : "";
    state.twin.elevationRow = rowSel.value;
  }
  if (!scene.assets.length) {
    const details = $("twin-details");
    if (details) details.innerHTML =
      "<h3>Details</h3><p class=\"hint\">Select a room, aisle, asset or device in the twin.</p>";
  }
  const m = scene.summary;
  const matched = state.twin.matchCount();
  const filtering = $("twin-search")?.value || $("twin-filter-type")?.value ||
    $("twin-filter-status")?.value;
  setStatus("twin-summary",
    `${plural(m.rooms, "room")}, ${plural(m.rows, "row")}, ` +
    `${plural(m.assets, "asset")}, ${plural(m.devices, "device")}` +
    `${m.occupancy != null ? `, mean rack occupancy ${m.occupancy}%` : ""}` +
    `${includePending ? " (draft)" : ""}` +
    `${filtering ? ` · ${matched} matching filter` : ""}. ` +
    "Placement modelled from tags; dimensions indicative.");
}
function twinDl(rows) {
  return "<dl>" + rows.map(([k, v]) =>
    `<dt>${esc(k)}</dt><dd>${esc(v ?? "-")}</dd>`).join("") + "</dl>";
}
function showTwinDetails(pick) {
  const el = $("twin-details");
  if (!pick || !el) return;
  if (pick.kind === "room") {
    const room = pick.room;
    const racks = room.assets.filter((a) => a.kind === "rack");
    el.innerHTML = `<h3>${esc(room.name)}</h3>` + twinDl([
      ["Site", room.site || "-"],
      ["Floor plate", `${room.w.toFixed(1)} × ${room.d.toFixed(1)} m (modelled)`],
      ["Area", `${room.area} m² (${room.areaSource})`],
      ["Rows", room.rowList.map((r) => r.name).join(", ")],
      ["Assets", room.assets.length],
      ["Rack cabinets", racks.length],
      ["Battery / UPS / HVAC",
        `${room.assets.filter((a) => a.kind === "battery").length} / ` +
        `${room.assets.filter((a) => a.kind === "ups").length} / ` +
        `${room.assets.filter((a) => a.kind === "hvac").length}`],
      ["Devices", room.assets.reduce((n, a) => n + a.devices.length, 0)],
      ["Pending review", room.assets.reduce((n, a) => n + a.pending, 0)],
    ]);
  } else if (pick.kind === "row") {
    const { room, row } = pick;
    el.innerHTML = `<h3>${esc(room.name)} · Row ${esc(row.name)}</h3>` + twinDl([
      ["Aisle", row.aisleAfter || "-"],
      ["Assets", row.assets.map((a) => a.label).join(", ")],
      ["Devices", row.assets.reduce((n, a) => n + a.devices.length, 0)],
      ["Pending review", row.assets.reduce((n, a) => n + a.pending, 0)],
    ]);
  } else if (pick.kind === "device" && pick.device) {
    const d = pick.device, a = pick.asset;
    el.innerHTML = `<h3>${esc(d.device_type)}</h3>` + twinDl([
      ["Room", d.room || a?.room || "-"],
      ["Row", a?.row || "-"],
      ["Asset", a?.label || d.rack || "-"],
      ["Position", d.start_u ? `U${d.start_u} (${d.height_u || 1}U)` : "-"],
      ["Vendor", d.vendor || "-"], ["Model", d.model || "-"],
      ["Serial", d.serial || "-"], ["Asset tag", d.asset_tag || "-"],
      ["Hostname", d.hostname || "-"],
      ["Confidence", d.ai_confidence === "" || d.ai_confidence == null
        ? "-" : d.ai_confidence],
      ["Status", d.status || a?.status || "-"],
    ]);
  } else {
    const a = pick.asset || pick.rack;
    if (!a) return;
    const byType = {};
    for (const d of a.devices) byType[d.device_type] =
      (byType[d.device_type] || 0) + 1;
    el.innerHTML = `<h3>${esc(a.label)}</h3>` + twinDl([
      ["Type", Twin3D.KIND[a.kind]?.label || a.kind],
      ["Room", a.room], ["Row", a.row],
      ["Status", a.status],
      ...(a.kind === "rack" ? [
        ["Height", a.heightU + "U"],
        ["Used / free", `${a.usedU}U / ${a.heightU - a.usedU}U`],
        ["Occupancy", a.occupancy + "%"]] : []),
      ["Devices", a.devices.length],
      ["Contents", Object.entries(byType)
        .map(([t, n]) => `${t} × ${n}`).join(", ") || "None recorded"],
      ["Pending review", a.pending],
      ["Anomalies flagged", a.anomalies],
      ...(a.captureName ? [["Source capture", a.captureName]] : []),
    ]);
  }
}
function renderBaselineSummaries() {
  const disc = discrepancyData();
  $("discrepancy-summary").innerHTML = state.baseline.length
    ? [`<span class="chip"><strong>${disc.counts.matched}</strong> matched</span>`,
       `<span class="chip warn"><strong>${disc.counts.missing}</strong> missing in audit</span>`,
       `<span class="chip warn"><strong>${disc.counts.extra}</strong> extra in audit</span>`,
       `<span class="chip"><strong>${disc.counts.moved}</strong> moved</span>`,
       `<span class="chip"><strong>${disc.counts.mismatch}</strong> field mismatches</span>`].join("")
    : "";
  const k = kpiData();
  $("kpi-summary").innerHTML = k.accuracy
    ? k.accuracy.per_field.map((f) =>
        `<span class="chip">${esc(f.field)}: <strong>${
          f.accuracy_percent === "" ? "-" : f.accuracy_percent + "%"}</strong> (n=${f.compared})</span>`).join("") +
      `<span class="chip">Overall: <strong>${k.accuracy.overall_percent}%</strong></span>`
    : "";
}
async function importReference(file, kind) {
  if (!Audit.can(state.role, "baseline")) {
    setStatus(kind + "-status", "This role cannot import reference files.", "error");
    return;
  }
  try {
    const records = await Audit.importTableFile(file);
    state[kind] = records;
    setStatus(kind + "-status",
      `${plural(records.length, "record")} imported from ${file.name}.`, "ok");
    renderBaselineSummaries();
  } catch (err) {
    setStatus(kind + "-status", "Import failed: " + (err.message || err), "error");
  }
}
function openEdit(index) {
  const r = state.inventory[index];
  if (!r) return;
  state.editingIndex = index;
  $("edit-type").value = r.class || "";
  $("edit-u").value = r.u_position ?? "";
  $("edit-height").value = r.u_height ?? "";
  $("edit-vendor").value = r.vendor || "";
  $("edit-model").value = r.model || "";
  $("edit-serial").value = serialAndLabels(r).serial;
  $("edit-asset-tag").value = r.asset_tag || "";
  $("edit-hostname").value = r.hostname || "";
  $("edit-room").value = r.room || "";
  $("edit-rack").value = r.rack || "";
  $("edit-panel").classList.remove("hidden");
  $("edit-panel").scrollIntoView({ behavior: "smooth", block: "center" });
}
function saveEdit() {
  const r = state.inventory[state.editingIndex];
  if (!r) return;
  const assetTag = $("edit-asset-tag").value.trim();
  const pattern = state.config?.labelling?.asset_tag_pattern;
  if (pattern && assetTag) {
    let valid = true;
    try { valid = new RegExp(pattern).test(assetTag); } catch (_) {}
    if (!valid) {
      setStatus("edit-status",
        "Asset tag does not match the configured pattern.", "error");
      return;
    }
  }
  const before = {
    class: r.class, u_position: r.u_position, u_height: r.u_height,
    vendor: r.vendor || "", model: r.model || "",
    serial: serialAndLabels(r).serial, asset_tag: r.asset_tag || "",
    hostname: r.hostname || "", room: r.room || "", rack: r.rack || "",
  };
  if (r.original_class === undefined) {
    r.original_class = before.class;
    r.original_u_position = before.u_position;
    r.original_u_height = before.u_height;
  }
  r.class = $("edit-type").value.trim() || r.class;
  r.category = state.config?.catalogue?.[r.class]?.category ||
    lookupClass(r.class).category;
  r.u_position = parseInt($("edit-u").value, 10) || null;
  r.u_height = parseInt($("edit-height").value, 10) || r.u_height;
  r.vendor = $("edit-vendor").value.trim();
  r.model = $("edit-model").value.trim();
  r.serial = $("edit-serial").value.trim();
  r.asset_tag = assetTag;
  r.hostname = $("edit-hostname").value.trim();
  r.room = $("edit-room").value.trim();
  r.rack = $("edit-rack").value.trim();
  const after = {
    class: r.class, u_position: r.u_position, u_height: r.u_height,
    vendor: r.vendor, model: r.model, serial: r.serial,
    asset_tag: r.asset_tag, hostname: r.hostname, room: r.room,
    rack: r.rack,
  };
  if (Object.keys(before).some((k) => before[k] !== after[k])) {
    r.corrected = true;
    r.edited_at = new Date().toISOString();
  }
  r.review_status = "approved";
  state.editingIndex = null;
  $("edit-panel").classList.add("hidden");
  persistInventory();
  renderInventory();
  renderBaselineSummaries();
  setStatus("review-status", "Item saved and approved.", "ok");
}

/* ---------------- wiring ---------------- */
document.addEventListener("DOMContentLoaded", async () => {
  loadSettings();
  await loadTaxonomy();
  state.config = Audit.loadConfig(Object.keys(FALLBACK_TAXONOMY));
  state.role = Audit.loadRole();
  checkSavedSession();
  renderCatalogue();
  applyRole();
  renderBaselineSummaries();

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
  renderCaptures();
  $("run-all").addEventListener("click", runAll);
  $("clear-captures").addEventListener("click", () => clearCaptures());
  $("new-batch").addEventListener("click", newBatch);
  $("clear-and-next").addEventListener("click", newBatch);
  $("reset-session").addEventListener("click", () => resetSession());
  $("reset-session-report").addEventListener("click", () => resetSession());
  $("capture-list").addEventListener("click", (e) => {
    const id = e.target.dataset?.removeCapture;
    if (id !== undefined) removeCapture(Number(id));
  });
  $("load-sample").addEventListener("click", loadSample);
  $("resume-previous")?.addEventListener("click", resumePreviousSession);
  $("discard-previous")?.addEventListener("click", discardPreviousSession);
  $("filter-review").addEventListener("change", renderInventory);
  $("export-excel").addEventListener("click", exportExcel);
  $("export-csv").addEventListener("click", exportCsv);
  $("export-json").addEventListener("click", exportJson);
  $("export-training")?.addEventListener("click", exportTrainingData);
  $("clear-inventory").addEventListener("click", () => {
    if (!Audit.can(state.role, "review") || !state.inventory.length) return;
    if (typeof confirm === "function" &&
        !confirm(`Clear inventory? ${plural(state.inventory.length, "item")} and their review state will be removed. Captures are kept.`)) return;
    state.inventory = [];
    state.editingIndex = null;
    $("edit-panel").classList.add("hidden");
    persistInventory();
    renderInventory();
    renderBaselineSummaries();
    setStatus("run-status", "Inventory cleared. Captures kept.", "ok");
  });
  $("inventory-table").addEventListener("click", (e) => {
    if (!Audit.can(state.role, "review")) return;
    const d = e.target.dataset || {};
    if (d.approve !== undefined) {
      state.inventory[Number(d.approve)].review_status = "approved";
    } else if (d.reject !== undefined) {
      state.inventory[Number(d.reject)].review_status = "rejected";
    } else if (d.edit !== undefined) {
      openEdit(Number(d.edit));
      return;
    } else if (d.remove !== undefined) {
      state.inventory.splice(Number(d.remove), 1);
    } else {
      return;
    }
    persistInventory();
    renderInventory();
    renderBaselineSummaries();
  });
  $("bulk-approve").addEventListener("click", () => {
    if (!Audit.can(state.role, "review")) return;
    const threshold = parseFloat($("bulk-threshold").value) || 0;
    let n = 0;
    for (const r of state.inventory) {
      if ((r.review_status === "pending" ||
           r.review_status === "needs_review") &&
          (r.confidence ?? 0) >= threshold) {
        r.review_status = "approved"; n++;
      }
    }
    persistInventory();
    renderInventory();
    renderBaselineSummaries();
    setStatus("review-status", `${plural(n, "item")} approved.`, "ok");
  });
  $("edit-save").addEventListener("click", saveEdit);
  $("edit-cancel").addEventListener("click", () => {
    state.editingIndex = null;
    $("edit-panel").classList.add("hidden");
  });
  $("include-pending").addEventListener("change", (e) => {
    state.includePending = e.target.checked;
    renderReportState();
    renderBaselineSummaries();
    refreshTwin();
  });
  $("twin-draft").addEventListener("change", refreshTwin);
  document.querySelectorAll("[data-twin-face]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-twin-face]").forEach((b) =>
        b.classList.toggle("active", b === btn));
      state.twin?.setFace(btn.dataset.twinFace);
    }));
  document.querySelectorAll("[data-twin-mode]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-twin-mode]").forEach((b) =>
        b.classList.toggle("active", b === btn));
      refreshTwin();
      state.twin?.setMode(btn.dataset.twinMode);
    }));
  document.querySelectorAll("[data-twin-layer]").forEach((box) =>
    box.addEventListener("change", () =>
      state.twin?.setLayers({ [box.dataset.twinLayer]: box.checked })));
  $("twin-color-mode")?.addEventListener("change", (e) =>
    state.twin?.setColorMode(e.target.value));
  $("twin-elevation-row")?.addEventListener("change", (e) =>
    state.twin?.setElevationRow(e.target.value));
  const applyTwinFilter = () => {
    refreshTwin();
    state.twin?.setFilter({ query: $("twin-search").value.trim(),
      type: $("twin-filter-type").value,
      status: $("twin-filter-status").value });
    refreshTwin();
  };
  ["twin-search", "twin-filter-type", "twin-filter-status"].forEach((id) =>
    $(id)?.addEventListener("input", applyTwinFilter));
  $("twin-snapshot")?.addEventListener("click", () => {
    refreshTwin();
    const url = state.twin?.snapshot();
    if (!url) return;
    const a = document.createElement("a");
    a.href = url;
    a.download = "digital-twin-" + exportFilename("png").slice(10);
    a.click();
  });
  $("role-select").addEventListener("change", (e) => {
    state.role = e.target.value;
    Audit.saveRole(state.role);
    applyRole();
  });
  $("cfg-save").addEventListener("click", savePlatformConfig);
  $("import-baseline").addEventListener("change", (e) => {
    if (e.target.files[0]) importReference(e.target.files[0], "baseline");
    e.target.value = "";
  });
  $("import-manual").addEventListener("change", (e) => {
    if (e.target.files[0]) importReference(e.target.files[0], "manual");
    e.target.value = "";
  });
  $("manual-from-approved").addEventListener("click", () => {
    state.manual = auditRecords(false);
    setStatus("manual-status",
      `${plural(state.manual.length, "approved item")} set as manual check.`, "ok");
    renderBaselineSummaries();
  });
  $("export-project").addEventListener("click", () => {
    if (!Audit.can(state.role, "export")) return;
    download("inventory-project-" + exportFilename("json").slice(10, 20) + ".json", JSON.stringify({
      inventory: state.inventory, baseline: state.baseline,
      manual: state.manual, config: state.config,
      twin: { summary: twinSummaryData(),
        captures: [...state.captures, ...state.twinCaptures]
          .map((c) => ({ name: c.name || "", tags: c.tags || {} })) },
    }, null, 2), "application/json");
    setStatus("project-status", "Project exported (metadata only, no images).", "ok");
  });
  $("import-project").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      state.inventory = Array.isArray(data.inventory) ? data.inventory : [];
      state.baseline = Array.isArray(data.baseline) ? data.baseline : [];
      state.manual = Array.isArray(data.manual) ? data.manual : [];
      state.twinCaptures = Array.isArray(data.twin?.captures)
        ? data.twin.captures : [];
      if (data.config) {
        state.config = data.config;
        Audit.saveConfig(state.config);
        renderCatalogue();
      }
      persistInventory();
      renderInventory();
      renderBaselineSummaries();
      setStatus("project-status", "Project imported.", "ok");
    } catch (err) {
      setStatus("project-status", "Import failed: " + (err.message || err), "error");
    }
  });
  window.addEventListener("resize", () => state.twin?.draw());
  // Redraw after the twin step becomes visible / layout settles.
  document.querySelectorAll('a[href="#twin-card"]').forEach((a) =>
    a.addEventListener("click", () =>
      requestAnimationFrame(() => state.twin?.draw())));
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

/* Test/automation hook (read-mostly handles into app state). */
window.DCIA = { state, reportItems, auditRecords, discrepancyData,
  kpiData, exportExcel, exportCsv, exportJson, buildTrainingDataExport,
  exportTrainingData, trainingExportSummary, isCorrected, zipStore,
  refreshTwin, renderInventory,
  renderCaptures, renderReportState, reviewCounts, pendingCount, canExport,
  exportFilename, addCapture, removeCapture, clearCaptures, newBatch,
  resetSession, renderBaselineSummaries, importReference, loadSample,
  checkSavedSession, resumePreviousSession, discardPreviousSession };
