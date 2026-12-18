"use strict";
/* 3D Digital Twin: facility scene renderer (hand-rolled canvas, no
   external library, zero external calls).
   Scene model follows DCIM practice (Sunbird dcTrack, Nlyte, Device42
   pattern): Site > Room floor plate > Row with hot/cold aisle > Rack /
   battery string rack / UPS / HVAC / power cabinet > Device by U.
   Placement is modelled from capture tags (room, row, rack, view) and
   detected equipment type. It is not photogrammetry: positions and
   room dimensions are indicative unless a room area tag is supplied.
   Views: 3D orbit, top-down floor plan, front elevation.
   Layers: equipment, capacity heatmap, power, cooling, labels,
   anomalies. Colour modes: type, occupancy, status. */
(function () {
  const U_H = 0.04445; // metres per U
  const KIND = {
    rack:      { w: 0.6, d: 1.0, label: "Rack cabinet", color: "#3c4356" },
    battery:   { w: 1.2, d: 0.8, label: "Battery string rack", color: "#4a5d3a" },
    ups:       { w: 0.9, d: 0.9, label: "UPS cabinet", color: "#5e35b1" },
    hvac:      { w: 1.0, d: 0.45, label: "HVAC unit", color: "#26a6c9" },
    power:     { w: 0.8, d: 0.6, label: "Power cabinet", color: "#ad1457" },
    shelf:     { w: 1.0, d: 0.6, label: "Equipment shelf", color: "#6d6a5e" },
  };
  const POWER_TYPES = ["PDU", "UPS", "Battery string", "Rectifier",
    "Power distribution panel"];
  const RACK_TYPES = ["Server", "Network switch", "Router", "Firewall",
    "Patch panel", "Storage array", "KVM console", "Optical transport shelf",
    "Blanking panel", "Cable manager", "Rack cabinet", "Empty rack space"];

  function shade(hex, f) {
    const n = parseInt(String(hex).replace("#", ""), 16);
    if (Number.isNaN(n)) return hex;
    const r = Math.min(255, Math.round(((n >> 16) & 255) * f));
    const g = Math.min(255, Math.round(((n >> 8) & 255) * f));
    const b = Math.min(255, Math.round((n & 255) * f));
    return `rgb(${r},${g},${b})`;
  }
  function heatColor(pct) { // capacity heatmap, DCIM convention
    if (pct == null) return "#cfd6e4";
    if (pct >= 80) return "#d64545";
    if (pct >= 60) return "#e8a13a";
    if (pct >= 25) return "#f2d06b";
    return "#7fc97f";
  }
  const key = (...parts) => parts.map((p) => p || "").join("|");

  /* ---------------- scene construction ---------------- */
  function assetKindFor(rec, rackHasOthers) {
    const t = rec.device_type;
    if (t === "HVAC unit") return "hvac";
    if (t === "Battery string") return "battery";
    if (t === "UPS") return (rec.start_u && rackHasOthers) ? "rack" : "ups";
    if (["Rectifier", "Power distribution panel"].includes(t))
      return rec.start_u ? "rack" : "power";
    if (t === "PDU") return rec.start_u ? "rack" : "power";
    if (RACK_TYPES.includes(t)) return "rack";
    return rec.start_u ? "rack" : "shelf";
  }
  function rowFor(rec, kind) {
    if (rec.row) return rec.row;
    if (kind === "battery" || kind === "ups" || kind === "power")
      return "Power";
    if (kind === "hvac") return "Cooling";
    return "A";
  }
  function buildScene(records, captures, catalogue) {
    records = records || []; captures = captures || [];
    const rackGroups = new Map();
    for (const r of records) {
      const k = key(r.room, r.row, r.rack);
      if (!rackGroups.has(k)) rackGroups.set(k, []);
      rackGroups.get(k).push(r);
    }
    const assets = new Map();
    const getAsset = (kind, rec, label) => {
      const room = rec.room || "Unassigned";
      const row = rowFor(rec, kind);
      const id = key(kind, room, row, rec.rack || label);
      if (!assets.has(id)) {
        assets.set(id, { id, kind, room, row,
          rack: rec.rack || "", label: label || rec.rack || KIND[kind].label,
          heightU: rec.rack_height || 42, devices: [], placeholder: false,
          w: KIND[kind].w, d: KIND[kind].d,
          h: kind === "rack" ? (rec.rack_height || 42) * U_H + 0.12
            : kind === "battery" ? 1.9 : kind === "hvac" ? 1.9
            : kind === "ups" ? 2.0 : kind === "power" ? 1.9 : 1.8,
          roomArea: Number(rec.room_area) > 0 ? Number(rec.room_area) : null,
          site: rec.site || "" });
      }
      const a = assets.get(id);
      if (rec.rack_height && kind === "rack") {
        a.heightU = rec.rack_height; a.h = rec.rack_height * U_H + 0.12;
      }
      if (Number(rec.room_area) > 0) a.roomArea = Number(rec.room_area);
      return a;
    };
    let seq = { battery: 0, ups: 0, hvac: 0, power: 0, shelf: 0 };
    for (const rec of records) {
      const mates = rackGroups.get(key(rec.room, rec.row, rec.rack)) || [];
      const others = mates.some((m) => m !== rec &&
        RACK_TYPES.includes(m.device_type));
      const kind = assetKindFor(rec, others);
      let label = rec.rack || "";
      if (!label && kind !== "rack")
        label = { battery: "BAT", ups: "UPS", hvac: "HVAC",
          power: "PWR", shelf: "SHELF" }[kind] + "-" + (++seq[kind]);
      if (!label) label = "Unassigned rack";
      const asset = getAsset(kind, rec, label);
      asset.devices.push({ ...rec,
        color: catalogue?.[rec.device_type]?.color });
    }
    // Capture placeholders: every photographed asset appears even with
    // zero approved detections; type comes from the view tag.
    const represented = new Set([...assets.values()].map((a) =>
      key(a.room, a.row, a.rack || a.label)));
    const kindPresent = new Set([...assets.values()].map((a) =>
      key(a.kind, a.room)));
    for (const cap of captures) {
      const t = cap.tags || cap;
      const view = t.view || "mixed";
      if (view === "serial-closeup") continue;
      const kind = view === "hvac" ? "hvac"
        : view === "power" ? "battery" : "rack";
      const room = t.room || "Unassigned";
      const row = t.row || rowFor({}, kind);
      const rack = t.rack || "";
      const k = key(room, row, rack);
      if (rack && represented.has(k)) continue;
      if (!rack && kindPresent.has(key(kind, room)) && room !== "Unassigned")
        continue;
      const label = rack || (kind === "battery" ? "Power / battery (draft)"
        : kind === "hvac" ? "HVAC (draft)" : "Unassigned rack (draft)");
      const asset = getAsset(kind,
        { room, row, rack, rack_height: t.rack_height || 42,
          room_area: t.room_area }, label);
      asset.placeholder = true;
      asset.captureName = cap.name || "";
      represented.add(k);
      kindPresent.add(key(kind, room));
    }
    // Per-asset derived state.
    for (const a of assets.values()) {
      const used = new Set();
      for (const d of a.devices) {
        if (a.kind === "rack" && d.start_u &&
            !["Rack cabinet", "Empty rack space"].includes(d.device_type))
          for (let u = d.start_u; u < d.start_u + (d.height_u || 1); u++)
            used.add(u);
      }
      a.usedU = a.kind === "rack" ? Math.min(a.heightU, used.size) : null;
      a.occupancy = a.kind === "rack"
        ? Math.round(a.usedU / a.heightU * 1000) / 10 : null;
      a.pending = a.devices.filter((d) =>
        ["Pending", "Needs review"].includes(d.status)).length;
      a.anomalies = a.devices.filter((d) =>
        d.status === "Needs review" ||
        (d.ai_confidence !== "" && d.ai_confidence != null &&
         Number(d.ai_confidence) < 0.5)).length +
        (a.placeholder && !a.devices.length ? 1 : 0);
      a.status = a.placeholder && !a.devices.length ? "Draft"
        : a.pending ? "Pending review" : "Approved";
    }
    // Rooms, rows, aisles, placement.
    const roomsMap = new Map();
    for (const a of assets.values()) {
      if (!roomsMap.has(a.room))
        roomsMap.set(a.room, { name: a.room, assets: [], rows: new Map(),
          areaTag: null, site: a.site || "" });
      const room = roomsMap.get(a.room);
      room.assets.push(a);
      if (a.roomArea) room.areaTag = a.roomArea;
      if (!room.rows.has(a.row)) room.rows.set(a.row, []);
      room.rows.get(a.row).push(a);
    }
    const rooms = [...roomsMap.values()].sort((a, b) =>
      (a.name === "Unassigned") - (b.name === "Unassigned") ||
      a.name.localeCompare(b.name));
    let roomX = 0;
    for (const room of rooms) {
      room.x = roomX; room.z = 0;
      const rowNames = [...room.rows.keys()].sort((a, b) =>
        (["Power", "Cooling"].includes(a)) -
        (["Power", "Cooling"].includes(b)) || a.localeCompare(b));
      let z = 0.9, maxW = 0;
      room.rowList = [];
      rowNames.forEach((rowName, i) => {
        const list = room.rows.get(rowName)
          .sort((a, b) => a.label.localeCompare(b.label));
        let x = 0.9;
        for (const a of list) {
          a.x = roomX + x; a.z = z; a.roomRef = room;
          x += a.w + 0.18;
        }
        maxW = Math.max(maxW, x);
        const depth = Math.max(...list.map((a) => a.d));
        room.rowList.push({ name: rowName, z, depth, assets: list,
          aisleAfter: i < rowNames.length - 1
            ? (i % 2 === 0 ? "Cold aisle" : "Hot aisle") : null });
        z += depth + 1.25; // aisle between rows
      });
      room.w = Math.max(3.2, maxW + 0.7);
      room.d = Math.max(3.0, z + 0.2);
      room.area = room.areaTag || Math.round(room.w * room.d * 10) / 10;
      room.areaSource = room.areaTag ? "entered" : "modelled, indicative";
      roomX += room.w + 2.0;
    }
    const all = [...assets.values()];
    const scene = { rooms, assets: all,
      site: records.find((r) => r.site)?.site || "" };
    scene.summary = summarize(scene);
    return scene;
  }
  function summarize(scene) {
    const byKind = {}, byType = {};
    let devices = 0, pending = 0, anomalies = 0;
    const occ = [];
    for (const a of scene.assets) {
      byKind[a.kind] = (byKind[a.kind] || 0) + 1;
      devices += a.devices.filter((d) =>
        !["Rack cabinet", "Empty rack space"].includes(d.device_type)).length;
      pending += a.pending || 0;
      anomalies += a.anomalies || 0;
      if (a.occupancy != null) occ.push(a.occupancy);
      for (const d of a.devices)
        byType[d.device_type] = (byType[d.device_type] || 0) + 1;
    }
    return { rooms: scene.rooms.length,
      rows: scene.rooms.reduce((n, r) => n + r.rowList.length, 0),
      assets: scene.assets.length, byKind, byType, devices, pending,
      anomalies,
      occupancy: occ.length
        ? Math.round(occ.reduce((n, v) => n + v, 0) / occ.length * 10) / 10
        : null,
      roomNames: scene.rooms.map((r) => r.name) };
  }

  /* ---------------- renderer ---------------- */
  class Twin {
    constructor(canvas, onPick) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.onPick = onPick || (() => {});
      this.scene = { rooms: [], assets: [], summary: summarize(
        { rooms: [], assets: [] }) };
      this.mode = "3d"; this.face = "front";
      this.layers = { equipment: true, capacity: false, power: false,
        cooling: false, labels: true, anomalies: false };
      this.colorMode = "type";
      this.filter = { query: "", type: "", status: "" };
      this.elevationRow = "";
      this.yaw = 0.55; this.pitch = 0.42; this.dist = 14;
      this.target = { x: 0, y: 1, z: 0 };
      this.pickables = [];
      this.viewW = 0; this.viewH = 0;
      this.userAdjusted = false;
      this._assetCount = -1;
      this.bindPointer();
      this.observe();
    }
    setData(scene) {
      // Accepts a scene from buildScene, or a bare asset/rack array.
      this.scene = Array.isArray(scene)
        ? { rooms: [], assets: scene, summary: null } : scene;
      if (this.scene.assets.length !== this._assetCount)
        this.userAdjusted = false;
      this._assetCount = this.scene.assets.length;
      this.measure();
      if (!this.userAdjusted) this.frameCamera();
      this.draw();
    }
    setMode(mode) { this.mode = mode; this.userAdjusted = false;
      this.measure(); this.frameCamera(); this.draw(); }
    setFace(face) { this.face = face; this.resetView(); }
    setLayers(layers) { Object.assign(this.layers, layers); this.draw(); }
    setColorMode(m) { this.colorMode = m; this.draw(); }
    setFilter(f) { Object.assign(this.filter, f); this.draw();
      return this.matchCount(); }
    setElevationRow(row) { this.elevationRow = row; this.draw(); }
    matches(asset) {
      const f = this.filter;
      if (f.type && asset.kind !== f.type &&
          !asset.devices.some((d) => d.device_type === f.type)) return false;
      if (f.status && asset.status !== f.status) return false;
      if (f.query) {
        const hay = [asset.label, asset.room, asset.row, asset.kind,
          ...asset.devices.flatMap((d) => [d.device_type, d.vendor,
            d.model, d.serial, d.asset_tag, d.hostname])]
          .join(" ").toLowerCase();
        if (!hay.includes(f.query.toLowerCase())) return false;
      }
      return true;
    }
    matchCount() {
      return this.scene.assets.filter((a) => this.matches(a)).length;
    }
    measure() {
      const rect = this.canvas.getBoundingClientRect
        ? this.canvas.getBoundingClientRect() : { width: 0, height: 0 };
      const w = rect.width || this.canvas.clientWidth || 0;
      const h = rect.height || this.canvas.clientHeight || 0;
      this._sizeIsFallback = !(w && h);
      this.viewW = Math.max(280, Math.round(w || 360));
      this.viewH = Math.max(280, Math.round(h || 420));
      return { w: this.viewW, h: this.viewH };
    }
    sceneBounds() {
      const pts = [];
      for (const r of this.scene.rooms)
        pts.push([r.x, 0, r.z], [r.x + r.w, 2.6, r.z + r.d]);
      for (const a of this.scene.assets)
        pts.push([a.x, 0, a.z], [a.x + a.w, a.h + 0.45, a.z + a.d]);
      if (!pts.length) return { minX: 0, maxX: 4, minY: 0, maxY: 2.6,
        minZ: 0, maxZ: 4 };
      return { minX: Math.min(...pts.map((p) => p[0])) - 0.3,
        maxX: Math.max(...pts.map((p) => p[0])) + 0.3,
        minY: 0, maxY: Math.max(...pts.map((p) => p[1])),
        minZ: Math.min(...pts.map((p) => p[2])) - 0.3,
        maxZ: Math.max(...pts.map((p) => p[2])) + 0.3 };
    }
    frameCamera() {
      if (!this.scene.assets.length) return;
      if (!this.viewW) this.measure();
      const b = this.sceneBounds();
      this.target = { x: (b.minX + b.maxX) / 2,
        y: (b.minY + b.maxY) / 2, z: (b.minZ + b.maxZ) / 2 };
      const corners = [];
      for (const x of [b.minX, b.maxX])
        for (const y of [b.minY, b.maxY])
          for (const z of [b.minZ, b.maxZ]) corners.push({ x, y, z });
      this.dist = Math.max(4, Math.hypot(b.maxX - b.minX,
        b.maxY - b.minY, b.maxZ - b.minZ));
      for (let i = 0; i < 8; i++) {
        const pts = corners.map((p) => this.project(p)).filter(Boolean);
        if (!pts.length) break;
        const wPx = Math.max(...pts.map((p) => p.sx)) -
          Math.min(...pts.map((p) => p.sx));
        const hPx = Math.max(...pts.map((p) => p.sy)) -
          Math.min(...pts.map((p) => p.sy));
        const ratio = Math.max(wPx / (this.viewW * 0.94),
          hPx / (this.viewH * 0.9));
        if (Math.abs(ratio - 1) < 0.01) break;
        this.dist = Math.max(2.5, Math.min(160, this.dist * ratio));
      }
      this._framedW = this.viewW; this._framedH = this.viewH;
      this._framedFallback = this._sizeIsFallback;
    }
    resetView() {
      this.yaw = 0.55; this.pitch = 0.42;
      this.userAdjusted = false;
      this.measure(); this.frameCamera(); this.draw();
    }
    observe() {
      const redraw = () => {
        if (typeof requestAnimationFrame === "function")
          requestAnimationFrame(() => this.draw());
        else this.draw();
      };
      this._redraw = redraw;
      if (typeof ResizeObserver === "function" &&
          this.canvas.parentElement)
        new ResizeObserver(redraw).observe(this.canvas.parentElement);
      if (typeof IntersectionObserver === "function")
        new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting)) redraw();
        }).observe(this.canvas);
      if (typeof document !== "undefined" && document.addEventListener)
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) redraw();
        });
      if (typeof window !== "undefined" && window.addEventListener)
        window.addEventListener("resize", redraw);
    }
    project(p) {
      if (!this.viewW) this.measure();
      const w = this.viewW, h = this.viewH;
      let x = p.x - this.target.x, y = p.y - this.target.y,
        z = p.z - this.target.z;
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      const x1 = x * cy - z * sy;
      const z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;
      const depth = z2 + this.dist;
      if (depth < 0.2) return null;
      const scale = (h * 1.15) / depth;
      return { sx: w / 2 + x1 * scale, sy: h / 2 - y2 * scale,
        depth, scale };
    }
    boxFaces(b) {
      const { x, y, z, w, h, d } = b;
      const c = [
        { x, y, z }, { x: x + w, y, z }, { x: x + w, y: y + h, z },
        { x, y: y + h, z }, { x, y, z: z + d }, { x: x + w, y, z: z + d },
        { x: x + w, y: y + h, z: z + d }, { x, y: y + h, z: z + d }];
      return [
        { pts: [c[0], c[1], c[2], c[3]], f: 1.0, side: "front" },
        { pts: [c[5], c[4], c[7], c[6]], f: 0.7, side: "back" },
        { pts: [c[4], c[0], c[3], c[7]], f: 0.8, side: "left" },
        { pts: [c[1], c[5], c[6], c[2]], f: 0.87, side: "right" },
        { pts: [c[3], c[2], c[6], c[7]], f: 1.12, side: "top" }];
    }
    assetAlpha(a) {
      let alpha = this.matches(a) ? 1 : 0.18;
      if (this.layers.power &&
          !["battery", "ups", "power"].includes(a.kind) &&
          !a.devices.some((d) => POWER_TYPES.includes(d.device_type)))
        alpha = Math.min(alpha, 0.25);
      if (this.layers.cooling && a.kind !== "hvac")
        alpha = Math.min(alpha, 0.35);
      return alpha;
    }
    assetColor(a) {
      if (this.colorMode === "occupancy" || this.layers.capacity)
        return heatColor(a.occupancy);
      if (this.colorMode === "status")
        return a.status === "Approved" ? "#0f9d63"
          : a.status === "Draft" ? "#9aa3b2" : "#e8a13a";
      return KIND[a.kind].color;
    }
    draw() {
      const { canvas, ctx } = this;
      const dpr = (typeof window !== "undefined" &&
        window.devicePixelRatio) || 1;
      const { w: W, h: H } = this.measure();
      const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw; canvas.height = bh;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (this.scene.assets.length &&
          (W !== this._framedW || H !== this._framedH ||
           (this._framedFallback && !this._sizeIsFallback)))
        this.frameCamera();
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, "#f4f1fb"); grad.addColorStop(1, "#e7eaf3");
      ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
      this.pickables = [];
      if (!this.scene.assets.length) {
        ctx.fillStyle = "#5a6070"; ctx.font = "600 15px Inter, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("No inventory or captures yet.", W / 2, H / 2 - 10);
        ctx.font = "13px Inter, sans-serif";
        ctx.fillText("Upload photos or load sample data to build the twin.",
          W / 2, H / 2 + 14);
        this.lastCheck = { faces: 0, inView: 0, W, H, dpr, bbox: null };
        return;
      }
      if (this.mode === "plan") this.drawPlan(W, H);
      else if (this.mode === "elevation") this.drawElevation(W, H);
      else this.draw3d(W, H);
      this.drawLegend(W, H);
      const inView = this.pickables.filter((f) => f.pts.some(
        (p) => p.sx >= 0 && p.sx <= W && p.sy >= 0 && p.sy <= H)).length;
      const allPts = this.pickables.flatMap((f) => f.pts);
      const bbox = allPts.length ? {
        minX: Math.min(...allPts.map((p) => p.sx)),
        maxX: Math.max(...allPts.map((p) => p.sx)),
        minY: Math.min(...allPts.map((p) => p.sy)),
        maxY: Math.max(...allPts.map((p) => p.sy)) } : null;
      this.lastCheck = { faces: this.pickables.length, inView, W, H, dpr,
        bbox, mode: this.mode };
    }
    poly(pts, fill, stroke, alpha) {
      const { ctx } = this;
      ctx.save();
      if (alpha != null) ctx.globalAlpha = alpha;
      ctx.beginPath();
      pts.forEach((p, i) => i ? ctx.lineTo(p.sx, p.sy)
        : ctx.moveTo(p.sx, p.sy));
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 0.7;
        ctx.stroke(); }
      ctx.restore();
    }
    label(text, sx, sy, bold) {
      if (!this.layers.labels) return;
      const { ctx } = this;
      ctx.font = (bold ? "700 " : "600 ") + "11px Inter, sans-serif";
      ctx.textAlign = "center";
      const wText = ctx.measureText(text).width + 10;
      ctx.fillStyle = "rgba(255,255,255,.92)";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(sx - wText / 2, sy - 10, wText, 18, 5);
      else ctx.rect(sx - wText / 2, sy - 10, wText, 18);
      ctx.fill(); ctx.strokeStyle = "#c9cfe0"; ctx.stroke();
      ctx.fillStyle = "#23283b"; ctx.fillText(text, sx, sy + 3);
    }
    draw3d(W, H) {
      const faces = [];
      const addBox = (box, color, pick, alpha, skipSides) => {
        for (const face of this.boxFaces(box)) {
          if (skipSides && skipSides.includes(face.side)) continue;
          const pts = face.pts.map((p) => this.project(p));
          if (pts.some((p) => !p)) continue;
          faces.push({ pts, depth: pts.reduce((n, p) => n + p.depth, 0) / 4,
            color: shade(color, face.f), pick, alpha });
        }
      };
      // Room floor plates, grid, aisles.
      for (const room of this.scene.rooms) {
        const corners = [[room.x, room.z], [room.x + room.w, room.z],
          [room.x + room.w, room.z + room.d], [room.x, room.z + room.d]]
          .map(([x, z]) => this.project({ x, y: 0, z }));
        if (corners.every(Boolean)) {
          this.poly(corners, room.name === "Unassigned" ? "#e8e2d4" : "#d9deeb",
            "#9aa3b2");
          this.pickables.push({ pts: corners,
            pick: { kind: "room", room } });
        }
        const grid = (x0, z0, x1, z1, color) => {
          const a = this.project({ x: x0, y: 0.01, z: z0 });
          const b = this.project({ x: x1, y: 0.01, z: z1 });
          if (!a || !b) return;
          const { ctx } = this;
          ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy);
          ctx.strokeStyle = color; ctx.lineWidth = 0.5; ctx.stroke();
        };
        for (let gx = Math.ceil(room.x); gx < room.x + room.w; gx++)
          grid(gx, room.z, gx, room.z + room.d, "rgba(120,130,160,.35)");
        for (let gz = Math.ceil(room.z); gz < room.z + room.d; gz++)
          grid(room.x, gz, room.x + room.w, gz, "rgba(120,130,160,.35)");
        for (const row of room.rowList) {
          if (!row.aisleAfter) continue;
          const z0 = row.z + row.depth + 0.1, z1 = z0 + 0.85;
          const ax0 = Math.min(...row.assets.map((a) => a.x)) - 0.15;
          const ax1 = Math.max(...row.assets.map((a) => a.x + a.w)) + 0.15;
          const pts = [[ax0, z0], [ax1, z0], [ax1, z1], [ax0, z1]]
            .map(([x, z]) => this.project({ x, y: 0.02, z }));
          if (pts.every(Boolean)) {
            const cold = row.aisleAfter.startsWith("Cold");
            this.poly(pts, cold ? "rgba(38,166,201,.30)"
              : "rgba(232,113,58,.30)", null,
              this.layers.cooling ? 1 : 0.75);
            this.pickables.push({ pts, pick: { kind: "row", room, row } });
            const c = this.project({ x: room.x + room.w / 2, y: 0.05,
              z: (z0 + z1) / 2 });
            if (c) this.label(row.aisleAfter, c.sx, c.sy);
          }
        }
      }
      for (const a of this.scene.assets) {
        const alpha = this.assetAlpha(a);
        const pick = { kind: "asset", asset: a, rack: a };
        const base = this.assetColor(a);
        if (a.kind === "rack") {
          addBox({ x: a.x, y: 0, z: a.z, w: a.w, h: a.h, d: a.d },
            this.colorMode === "type" && !this.layers.capacity
              ? "#3c4356" : base, pick, alpha, ["front"]);
          if (this.layers.equipment) {
            const occupied = new Set();
            for (const d of a.devices)
              if (d.start_u && !["Rack cabinet", "Empty rack space"]
                  .includes(d.device_type))
                for (let u = d.start_u; u < d.start_u + (d.height_u || 1); u++)
                  occupied.add(u);
            for (let u = 1; u <= a.heightU; u++) {
              if (occupied.has(u)) continue;
              const zOff = this.face === "front" ? 0.005 : a.d - 0.05;
              addBox({ x: a.x + 0.05, y: 0.06 + (u - 1) * U_H,
                z: a.z + zOff, w: a.w - 0.1, h: U_H * 0.92, d: 0.045 },
                "#eef1f7", pick, alpha);
            }
            for (const d of a.devices) {
              if (["Rack cabinet", "Empty rack space", "HVAC unit",
                   "Battery string"].includes(d.device_type)) continue;
              const depth = 0.8;
              const zOff = this.face === "front" ? 0.03 : a.d - depth - 0.03;
              addBox({ x: a.x + 0.045,
                y: 0.06 + ((d.start_u || 1) - 1) * U_H, z: a.z + zOff,
                w: a.w - 0.09, h: (d.height_u || 1) * U_H * 0.94, d: depth },
                this.colorMode === "type" ? (d.color || "#7a7f8c") : base,
                { kind: "device", asset: a, rack: a, device: d }, alpha);
            }
          }
        } else if (a.kind === "battery") {
          // Open-frame string rack: posts, shelf tiers, battery blocks.
          for (const [px, pz] of [[0, 0], [a.w - 0.06, 0],
              [0, a.d - 0.06], [a.w - 0.06, a.d - 0.06]])
            addBox({ x: a.x + px, y: 0, z: a.z + pz, w: 0.06, h: a.h,
              d: 0.06 }, "#4a5568", pick, alpha);
          const tiers = Math.max(2, Math.min(5,
            a.devices.length || 4));
          for (let t = 0; t < tiers; t++) {
            const y = 0.15 + t * (a.h - 0.35) / tiers;
            addBox({ x: a.x, y, z: a.z, w: a.w, h: 0.04, d: a.d },
              "#8a94a6", pick, alpha);
            if (this.layers.equipment)
              for (let bIdx = 0; bIdx < 6; bIdx++)
                addBox({ x: a.x + 0.06 + bIdx * (a.w - 0.12) / 6,
                  y: y + 0.04, z: a.z + 0.08,
                  w: (a.w - 0.18) / 6, h: (a.h - 0.5) / tiers,
                  d: a.d - 0.16 },
                  this.colorMode === "type" ? "#558b2f" : base,
                  { kind: "device", asset: a, rack: a,
                    device: a.devices[Math.min(t, a.devices.length - 1)] ||
                      { device_type: "Battery string", status: a.status } },
                  alpha);
          }
        } else {
          addBox({ x: a.x, y: 0, z: a.z, w: a.w, h: a.h, d: a.d },
            base, pick, alpha);
          if (this.layers.equipment) {
            // Front panel detail: display / grille / breakers.
            const zOff = this.face === "front" ? -0.02 : a.d - 0.03;
            const panelColor = a.kind === "hvac" ? "#bfe6f2"
              : a.kind === "ups" ? "#d1c4e9" : "#f8bbd0";
            addBox({ x: a.x + a.w * 0.18, y: a.h * 0.55, z: a.z + zOff,
              w: a.w * 0.64, h: a.h * 0.32, d: 0.05 }, panelColor,
              pick, alpha);
            addBox({ x: a.x + a.w * 0.3, y: a.h * 0.78, z: a.z + zOff - 0.01,
              w: a.w * 0.4, h: 0.16, d: 0.05 }, "#23283b", pick, alpha);
          }
        }
        if (this.layers.anomalies && a.anomalies > 0) {
          const p = this.project({ x: a.x + a.w, y: a.h + 0.18, z: a.z });
          if (p) {
            const { ctx } = this;
            ctx.save(); ctx.globalAlpha = alpha;
            ctx.beginPath(); ctx.arc(p.sx, p.sy, 9, 0, 7);
            ctx.fillStyle = "#d92d20"; ctx.fill();
            ctx.fillStyle = "#fff"; ctx.font = "700 11px Inter, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText(String(a.anomalies), p.sx, p.sy + 4);
            ctx.restore();
          }
        }
      }
      faces.sort((a, b) => b.depth - a.depth);
      for (const face of faces) {
        this.poly(face.pts, face.color, "rgba(20,24,40,.28)", face.alpha);
        if (face.pick) this.pickables.push(face);
      }
      // Labels after geometry.
      for (const room of this.scene.rooms) {
        const p = this.project({ x: room.x + room.w / 2, y: 2.75,
          z: room.z + room.d / 2 });
        if (p) this.label(`${room.name} · ${room.area} m² ` +
          `(${room.areaSource})`, p.sx, p.sy, true);
      }
      for (const a of this.scene.assets) {
        const p = this.project({ x: a.x + a.w / 2, y: a.h + 0.22,
          z: a.z + a.d / 2 });
        if (!p) continue;
        let text = a.label + (a.placeholder && !a.devices.length
          ? " (draft)" : "");
        if (this.layers.capacity && a.occupancy != null)
          text += ` ${a.occupancy}%`;
        this.label(text, p.sx, p.sy);
      }
    }
    fit2d(bounds, W, H) {
      const scale = Math.min((W * 0.94) / Math.max(0.1, bounds.w),
        (H * 0.88) / Math.max(0.1, bounds.h));
      return { scale,
        ox: W / 2 - (bounds.x + bounds.w / 2) * scale,
        oy: H / 2 - (bounds.y + bounds.h / 2) * scale };
    }
    drawPlan(W, H) {
      const b = this.sceneBounds();
      const fit = this.fit2d({ x: b.minX, y: b.minZ,
        w: b.maxX - b.minX, h: b.maxZ - b.minZ }, W, H);
      const P = (x, z) => ({ sx: fit.ox + x * fit.scale,
        sy: fit.oy + z * fit.scale });
      const rect = (x, z, w, d) => [P(x, z), P(x + w, z),
        P(x + w, z + d), P(x, z + d)];
      for (const room of this.scene.rooms) {
        const pts = rect(room.x, room.z, room.w, room.d);
        this.poly(pts, room.name === "Unassigned" ? "#e8e2d4" : "#dfe5f2",
          "#9aa3b2");
        this.pickables.push({ pts, pick: { kind: "room", room } });
        const { ctx } = this;
        ctx.save(); ctx.strokeStyle = "rgba(120,130,160,.4)";
        ctx.lineWidth = 0.5;
        for (let gx = Math.ceil(room.x); gx < room.x + room.w; gx++) {
          const a = P(gx, room.z), c = P(gx, room.z + room.d);
          ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(c.sx, c.sy);
          ctx.stroke();
        }
        for (let gz = Math.ceil(room.z); gz < room.z + room.d; gz++) {
          const a = P(room.x, gz), c = P(room.x + room.w, gz);
          ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(c.sx, c.sy);
          ctx.stroke();
        }
        ctx.restore();
        for (const row of room.rowList) {
          if (!row.aisleAfter) continue;
          const ax0 = Math.min(...row.assets.map((a) => a.x)) - 0.15;
          const ax1 = Math.max(...row.assets.map((a) => a.x + a.w)) + 0.15;
          const pts2 = rect(ax0, row.z + row.depth + 0.1, ax1 - ax0, 0.85);
          this.poly(pts2, row.aisleAfter.startsWith("Cold")
            ? "rgba(38,166,201,.35)" : "rgba(232,113,58,.35)", null);
          this.pickables.push({ pts: pts2,
            pick: { kind: "row", room, row } });
          const c = P((ax0 + ax1) / 2, row.z + row.depth + 0.52);
          this.label(row.aisleAfter, c.sx, c.sy);
        }
        const rp = P(room.x + room.w / 2, room.z + 0.35);
        this.label(`${room.name} · ${room.w.toFixed(1)}×${room.d.toFixed(1)} m ` +
          `· ${room.area} m² (${room.areaSource})`, rp.sx, rp.sy, true);
      }
      for (const a of this.scene.assets) {
        const pts = rect(a.x, a.z, a.w, a.d);
        this.poly(pts, this.assetColor(a), "rgba(20,24,40,.4)",
          this.assetAlpha(a));
        this.pickables.push({ pts,
          pick: { kind: "asset", asset: a, rack: a } });
        const c = P(a.x + a.w / 2, a.z + a.d / 2);
        this.label(a.label + (this.layers.capacity &&
          a.occupancy != null ? ` ${a.occupancy}%` : ""), c.sx, c.sy);
        if (this.layers.anomalies && a.anomalies > 0)
          this.label("! " + a.anomalies, c.sx, c.sy - 20);
      }
    }
    drawElevation(W, H) {
      let assets = this.scene.assets.filter((a) =>
        !this.elevationRow || key(a.room, a.row) === this.elevationRow ||
        a.row === this.elevationRow);
      if (!assets.length) assets = this.scene.assets;
      const minX = Math.min(...assets.map((a) => a.x));
      const maxX = Math.max(...assets.map((a) => a.x + a.w));
      const maxY = Math.max(...assets.map((a) => a.h)) + 0.5;
      const fit = this.fit2d({ x: minX, y: 0, w: maxX - minX, h: maxY },
        W, H);
      const P = (x, y) => ({ sx: fit.ox + x * fit.scale,
        sy: fit.oy + (maxY - y) * fit.scale });
      const rect = (x, y, w, h) => [P(x, y + h), P(x + w, y + h),
        P(x + w, y), P(x, y)];
      // Floor line + U ruler.
      const fl = [P(minX - 0.3, 0), P(maxX + 0.3, 0)];
      const { ctx } = this;
      ctx.beginPath(); ctx.moveTo(fl[0].sx, fl[0].sy);
      ctx.lineTo(fl[1].sx, fl[1].sy);
      ctx.strokeStyle = "#9aa3b2"; ctx.lineWidth = 1.5; ctx.stroke();
      for (const a of assets) {
        const alpha = this.assetAlpha(a);
        const pts = rect(a.x, 0, a.w, a.h);
        this.poly(pts, a.kind === "rack" ? "#3c4356" : this.assetColor(a),
          "rgba(20,24,40,.4)", alpha);
        this.pickables.push({ pts,
          pick: { kind: "asset", asset: a, rack: a } });
        if (this.layers.equipment && a.kind === "rack") {
          for (let u = 1; u <= a.heightU; u += 6) {
            const p = P(a.x - 0.04, 0.06 + (u - 1) * U_H);
            ctx.fillStyle = "#5a6070"; ctx.font = "9px Inter, sans-serif";
            ctx.textAlign = "right"; ctx.fillText("U" + u, p.sx, p.sy + 3);
          }
          for (const d of a.devices) {
            if (["Rack cabinet", "Empty rack space", "HVAC unit",
                 "Battery string"].includes(d.device_type)) continue;
            const dp = rect(a.x + 0.045,
              0.06 + ((d.start_u || 1) - 1) * U_H, a.w - 0.09,
              (d.height_u || 1) * U_H * 0.94);
            this.poly(dp, this.colorMode === "type"
              ? (d.color || "#7a7f8c") : this.assetColor(a),
              "rgba(20,24,40,.35)", alpha);
            this.pickables.push({ pts: dp, pick: { kind: "device",
              asset: a, rack: a, device: d } });
          }
        } else if (this.layers.equipment && a.kind === "battery") {
          const tiers = Math.max(2, Math.min(5, a.devices.length || 4));
          for (let t = 0; t < tiers; t++) {
            const y = 0.15 + t * (a.h - 0.35) / tiers;
            const dp = rect(a.x + 0.05, y, a.w - 0.1, (a.h - 0.5) / tiers);
            this.poly(dp, this.colorMode === "type" ? "#558b2f"
              : this.assetColor(a), "rgba(20,24,40,.35)", alpha);
          }
        }
        const lp = P(a.x + a.w / 2, a.h + 0.28);
        this.label(a.label + (a.occupancy != null &&
          this.layers.capacity ? ` ${a.occupancy}%` : ""), lp.sx, lp.sy);
        const rp = P(a.x + a.w / 2, -0.18);
        this.label(`${a.room} · Row ${a.row}`, rp.sx, rp.sy);
      }
    }
    drawLegend(W, H) {
      if (!this.layers.labels) return;
      const { ctx } = this;
      const entries = [];
      if (this.colorMode === "occupancy" || this.layers.capacity) {
        entries.push(["Under 25% full", heatColor(10)],
          ["25–60% full", heatColor(40)], ["60–80% full", heatColor(70)],
          ["Over 80% full", heatColor(90)]);
      } else if (this.colorMode === "status") {
        entries.push(["Approved", "#0f9d63"], ["Pending review", "#e8a13a"],
          ["Draft placeholder", "#9aa3b2"]);
      } else {
        const kinds = [...new Set(this.scene.assets.map((a) => a.kind))];
        for (const k of kinds) entries.push([KIND[k].label, KIND[k].color]);
        const types = [...new Map(this.scene.assets.flatMap((a) => a.devices)
          .filter((d) => !["Rack cabinet", "Empty rack space"]
            .includes(d.device_type))
          .map((d) => [d.device_type, d.color || "#7a7f8c"])).entries()];
        for (const [t, c] of types.slice(0, 8)) entries.push([t, c]);
        entries.push(["Free U", "#eef1f7"], ["Cold aisle", "#8fd3e8"],
          ["Hot aisle", "#f2b28a"]);
      }
      ctx.textAlign = "left"; ctx.font = "11.5px Inter, sans-serif";
      let ly = 18;
      for (const [text, color] of entries.slice(0, 14)) {
        if (ly > H - 14) break;
        ctx.fillStyle = "rgba(255,255,255,.78)";
        ctx.fillRect(8, ly - 12, ctx.measureText(text).width + 34, 17);
        ctx.fillStyle = color; ctx.fillRect(14, ly - 9, 12, 12);
        ctx.strokeStyle = "rgba(20,24,40,.3)";
        ctx.strokeRect(14, ly - 9, 12, 12);
        ctx.fillStyle = "#23283b"; ctx.fillText(text, 32, ly + 1);
        ly += 18;
      }
    }
    snapshot() {
      this.draw();
      return this.canvas.toDataURL
        ? this.canvas.toDataURL("image/png") : null;
    }
    bindPointer() {
      const canvas = this.canvas;
      let drag = null, moved = false;
      canvas.addEventListener("pointerdown", (e) => {
        drag = { x: e.clientX, y: e.clientY,
          pan: e.shiftKey || e.button === 2 };
        moved = false;
        if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId);
      });
      canvas.addEventListener("pointermove", (e) => {
        if (!drag || this.mode !== "3d") return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) {
          moved = true; this.userAdjusted = true;
        }
        if (drag.pan) {
          const s = this.dist / 600;
          this.target.x -= dx * s * Math.cos(this.yaw);
          this.target.z += dx * s * Math.sin(this.yaw);
          this.target.y += dy * s;
        } else {
          this.yaw -= dx * 0.008;
          this.pitch = Math.max(0.05, Math.min(1.35,
            this.pitch + dy * 0.006));
        }
        drag.x = e.clientX; drag.y = e.clientY;
        this.draw();
      });
      canvas.addEventListener("pointerup", (e) => {
        const wasDrag = moved;
        drag = null;
        if (!wasDrag) this.pick(e);
      });
      canvas.addEventListener("contextmenu", (e) => e.preventDefault());
      canvas.addEventListener("wheel", (e) => {
        if (this.mode !== "3d") return;
        e.preventDefault();
        this.userAdjusted = true;
        this.dist = Math.max(3, Math.min(120,
          this.dist * (e.deltaY > 0 ? 1.1 : 0.9)));
        this.draw();
      }, { passive: false });
    }
    pick(e) {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      for (let i = this.pickables.length - 1; i >= 0; i--) {
        const pts = this.pickables[i].pts;
        let inside = false;
        for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
          const xi = pts[a].sx, yi = pts[a].sy;
          const xj = pts[b].sx, yj = pts[b].sy;
          if ((yi > y) !== (yj > y) &&
              x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) { this.onPick(this.pickables[i].pick); return; }
      }
    }
  }

  /* Backwards-compatible layout(): returns the full scene. */
  function layout(records, catalogue) {
    return buildScene(records, [], catalogue);
  }
  window.Twin3D = { Twin, layout, buildScene, summarize, KIND, heatColor };
})();
