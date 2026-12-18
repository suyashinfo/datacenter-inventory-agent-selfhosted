"use strict";
/* 3D Digital Twin: hand-rolled canvas renderer (no external library).
   Rooms -> rows -> rack cabinets; devices placed by Start U / Height U.
   Orbit: drag. Zoom: wheel. Pan: shift-drag or right-drag. Click a
   rack or device for details. Painter-sorted boxes; handles hundreds
   of devices. */
(function () {
  const U_H = 0.04445; // metres per U
  const RACK_W = 0.6, RACK_D = 1.0;

  function shade(hex, f) {
    const n = parseInt(String(hex).replace("#", ""), 16);
    const r = Math.min(255, Math.round(((n >> 16) & 255) * f));
    const g = Math.min(255, Math.round(((n >> 8) & 255) * f));
    const b = Math.min(255, Math.round((n & 255) * f));
    return `rgb(${r},${g},${b})`;
  }

  class Twin {
    constructor(canvas, onPick) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.onPick = onPick || (() => {});
      this.racks = [];
      this.face = "front";
      this.yaw = 0.55; this.pitch = 0.38; this.dist = 14;
      this.target = { x: 0, y: 1, z: 0 };
      this.pickables = [];
      this.viewW = 0; this.viewH = 0;
      this.userAdjusted = false;
      this._rackCount = -1;
      this.bindPointer();
      this.observe();
    }
    setData(racks) {
      this.racks = racks; // [{room,row,rack,height,devices:[{...}]}]
      if (racks.length !== this._rackCount) this.userAdjusted = false;
      this._rackCount = racks.length;
      this.measure();
      if (!this.userAdjusted) this.frameCamera();
      this.draw();
    }
    /* Canvas CSS size, from the canvas itself only. The grid parent is
       taller than the canvas on phones (details stack below it), so
       falling back to parent.clientHeight framed the scene for a
       ~760px viewport inside a 420px canvas: centre below the canvas,
       only rack tops visible. Fallback is a phone-sized default, and
       draw() reframes once a real size appears. */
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
    /* Scene bounds including floor margin and rack labels. */
    sceneBounds() {
      const minX = Math.min(...this.racks.map((r) => r.x)) - 0.35;
      const maxX = Math.max(...this.racks.map((r) => r.x)) + RACK_W + 0.35;
      const minZ = Math.min(...this.racks.map((r) => r.z)) - 0.35;
      const maxZ = Math.max(...this.racks.map((r) => r.z)) + RACK_D + 0.35;
      const maxY = Math.max(...this.racks.map(
        (r) => r.height * U_H + 0.45));
      return { minX, maxX, minY: 0, maxY, minZ, maxZ };
    }
    /* Fit the whole scene inside the viewport by projecting the scene
       bounding-box corners and solving for distance, instead of a
       bounding-sphere estimate. Target is the bounds centre, so the
       projected scene is centred vertically and horizontally. */
    frameCamera() {
      if (!this.racks.length) return;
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
        // Perspective: projected size ~ 1/dist. Scale dist so the
        // larger constraint fills 92% width / 88% height.
        const ratio = Math.max(wPx / (this.viewW * 0.92),
          hPx / (this.viewH * 0.88));
        if (Math.abs(ratio - 1) < 0.01) break;
        this.dist = Math.max(2.5, Math.min(120, this.dist * ratio));
      }
      this._framedW = this.viewW; this._framedH = this.viewH;
      this._framedFallback = this._sizeIsFallback;
    }
    resetView() {
      this.yaw = 0.55; this.pitch = 0.38;
      this.userAdjusted = false;
      this.measure();
      this.frameCamera();
      this.draw();
    }
    observe() {
      const redraw = () => {
        if (typeof requestAnimationFrame === "function")
          requestAnimationFrame(() => this.draw());
        else this.draw();
      };
      this._redraw = redraw;
      if (typeof ResizeObserver === "function" &&
          this.canvas.parentElement) {
        new ResizeObserver(redraw).observe(this.canvas.parentElement);
      }
      if (typeof IntersectionObserver === "function") {
        new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting)) redraw();
        }).observe(this.canvas);
      }
      if (typeof document !== "undefined" &&
          document.addEventListener) {
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) redraw();
        });
      }
      if (typeof window !== "undefined" && window.addEventListener)
        window.addEventListener("resize", redraw);
    }
    /* Front/Rear also resets the camera, so a clipped view always has
       a one-tap recovery. */
    setFace(face) { this.face = face; this.resetView(); }
    project(p) {
      // CSS pixels, matching the DPR transform in draw(). Using
      // canvas.width/height here (device pixels) pushed the scene
      // off-canvas on phones with devicePixelRatio 2-3.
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
        { x: x + w, y: y + h, z: z + d }, { x, y: y + h, z: z + d },
      ];
      // front(z), back(z+d), left, right, top
      return [
        { pts: [c[0], c[1], c[2], c[3]], f: 1.0, side: "front" },
        { pts: [c[5], c[4], c[7], c[6]], f: 0.72, side: "back" },
        { pts: [c[4], c[0], c[3], c[7]], f: 0.82, side: "left" },
        { pts: [c[1], c[5], c[6], c[2]], f: 0.88, side: "right" },
        { pts: [c[3], c[2], c[6], c[7]], f: 1.12, side: "top" },
      ];
    }
    draw() {
      const { canvas, ctx } = this;
      const dpr = window.devicePixelRatio || 1;
      const { w: W, h: H } = this.measure();
      const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw; canvas.height = bh;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Reframe whenever the real size differs from the framed size,
      // even after orbiting: framing computed for a wrong/fallback
      // size must never lock in. Angles are preserved; only target
      // and distance are refit.
      if (this.racks.length &&
          (W !== this._framedW || H !== this._framedH ||
           (this._framedFallback && !this._sizeIsFallback)))
        this.frameCamera();
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, "#f4f1fb"); grad.addColorStop(1, "#e7eaf3");
      ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
      this.pickables = [];
      if (!this.racks.length) {
        ctx.fillStyle = "#5a6070"; ctx.font = "600 15px Inter, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("No approved inventory yet.", W / 2, H / 2 - 10);
        ctx.font = "13px Inter, sans-serif";
        ctx.fillText("Approve items in Review, or enable draft view.", W / 2, H / 2 + 14);
        return;
      }
      const faces = [];
      const addBox = (box, color, pick, skipSides) => {
        for (const face of this.boxFaces(box)) {
          if (skipSides && skipSides.includes(face.side)) continue;
          const pts = face.pts.map((p) => this.project(p));
          if (pts.some((p) => !p)) continue;
          const depth = pts.reduce((n, p) => n + p.depth, 0) / 4;
          faces.push({ pts, depth, color: shade(color, face.f),
            pick, side: face.side });
        }
      };
      // Floor per room extent
      const maxX = Math.max(...this.racks.map((r) => r.x)) + 1.2;
      const maxZ = Math.max(...this.racks.map((r) => r.z)) + 1.6;
      const floor = [{ x: -0.8, y: 0, z: -0.8 }, { x: maxX, y: 0, z: -0.8 },
        { x: maxX, y: 0, z: maxZ }, { x: -0.8, y: 0, z: maxZ }]
        .map((p) => this.project(p));
      if (floor.every(Boolean)) {
        ctx.beginPath();
        floor.forEach((p, i) => i ? ctx.lineTo(p.sx, p.sy) : ctx.moveTo(p.sx, p.sy));
        ctx.closePath(); ctx.fillStyle = "#d9deeb"; ctx.fill();
        ctx.strokeStyle = "#b9c0d4"; ctx.stroke();
      }
      for (const rack of this.racks) {
        const rackH = rack.height * U_H + 0.12;
        // Cabinet as frame: sides, top and back panel; front stays open
        // so devices and free U are visible.
        addBox({ x: rack.x, y: 0, z: rack.z, w: RACK_W, h: rackH, d: RACK_D },
          "#3c4356", { kind: "rack", rack }, ["front"]);
        const occupied = new Set();
        for (const dev of rack.devices) {
          if (!dev.start_u) continue;
          for (let u = dev.start_u; u < dev.start_u + (dev.height_u || 1); u++)
            occupied.add(u);
        }
        // Free U slab (front face inset)
        for (let u = 1; u <= rack.height; u++) {
          if (occupied.has(u)) continue;
          const y = 0.06 + (u - 1) * U_H;
          const zOff = this.face === "front" ? 0.005 : RACK_D - 0.05;
          addBox({ x: rack.x + 0.05, y, z: rack.z + zOff,
            w: RACK_W - 0.1, h: U_H * 0.92, d: 0.045 },
            "#eef1f7", { kind: "rack", rack });
        }
        for (const dev of rack.devices) {
          if (dev.device_type === "Rack cabinet" ||
              dev.device_type === "Empty rack space") continue;
          const hU = dev.height_u || 1;
          const startU = dev.start_u || 1;
          const y = 0.06 + (startU - 1) * U_H;
          const isHvac = dev.device_type === "HVAC unit";
          const depth = isHvac ? 0.35 : 0.8;
          const zOff = this.face === "front"
            ? 0.03 : RACK_D - depth - 0.03;
          addBox({ x: rack.x + 0.045, y, z: rack.z + zOff,
            w: RACK_W - 0.09, h: hU * U_H * 0.94, d: depth },
            dev.color || "#7a7f8c", { kind: "device", rack, device: dev });
        }
      }
      faces.sort((a, b) => b.depth - a.depth);
      for (const face of faces) {
        ctx.beginPath();
        face.pts.forEach((p, i) =>
          i ? ctx.lineTo(p.sx, p.sy) : ctx.moveTo(p.sx, p.sy));
        ctx.closePath();
        ctx.fillStyle = face.color; ctx.fill();
        ctx.strokeStyle = "rgba(20,24,40,.28)"; ctx.lineWidth = 0.6;
        ctx.stroke();
        if (face.pick) this.pickables.push(face);
      }
      // Rack labels
      ctx.font = "600 11px Inter, sans-serif"; ctx.textAlign = "center";
      for (const rack of this.racks) {
        const p = this.project({ x: rack.x + RACK_W / 2,
          y: rack.height * U_H + 0.28, z: rack.z + RACK_D / 2 });
        if (!p) continue;
        const text = (rack.rack || rack.room || "Rack") +
          (rack.placeholder && !rack.devices.some((d) => d.device_type !== "Rack cabinet") ? " (draft)" : "");
        const wText = ctx.measureText(text).width + 10;
        ctx.fillStyle = "rgba(255,255,255,.92)";
        ctx.beginPath();
        ctx.roundRect(p.sx - wText / 2, p.sy - 10, wText, 18, 5);
        ctx.fill(); ctx.strokeStyle = "#c9cfe0"; ctx.stroke();
        ctx.fillStyle = "#23283b"; ctx.fillText(text, p.sx, p.sy + 3);
      }
      // Legend
      const types = [...new Map(this.racks.flatMap((r) => r.devices)
        .filter((d) => d.device_type !== "Rack cabinet")
        .map((d) => [d.device_type, d.color || "#7a7f8c"])).entries()];
      ctx.textAlign = "left"; ctx.font = "11.5px Inter, sans-serif";
      let ly = 18;
      for (const [type, color] of types.slice(0, 12)) {
        ctx.fillStyle = color; ctx.fillRect(14, ly - 9, 12, 12);
        ctx.strokeStyle = "rgba(20,24,40,.3)"; ctx.strokeRect(14, ly - 9, 12, 12);
        ctx.fillStyle = "#23283b"; ctx.fillText(type, 32, ly + 1);
        ly += 18;
      }
      ctx.fillStyle = "#eef1f7"; ctx.fillRect(14, ly - 9, 12, 12);
      ctx.strokeRect(14, ly - 9, 12, 12);
      ctx.fillStyle = "#23283b"; ctx.fillText("Free U", 32, ly + 1);
      // Self-check (console only): faces projected inside viewport.
      const inView = this.pickables.filter((f) => f.pts.some(
        (p) => p.sx >= 0 && p.sx <= W && p.sy >= 0 && p.sy <= H)).length;
      const allPts = this.pickables.flatMap((f) => f.pts);
      const bbox = allPts.length ? {
        minX: Math.min(...allPts.map((p) => p.sx)),
        maxX: Math.max(...allPts.map((p) => p.sx)),
        minY: Math.min(...allPts.map((p) => p.sy)),
        maxY: Math.max(...allPts.map((p) => p.sy)) } : null;
      this.lastCheck = { faces: this.pickables.length, inView, W, H, dpr,
        bbox };
      if (typeof console !== "undefined" && console.debug)
        console.debug("[twin] faces", this.pickables.length,
          "in viewport", inView, "size", W + "x" + H, "dpr", dpr);
    }
    bindPointer() {
      const canvas = this.canvas;
      let drag = null, moved = false;
      canvas.addEventListener("pointerdown", (e) => {
        drag = { x: e.clientX, y: e.clientY,
          pan: e.shiftKey || e.button === 2 };
        moved = false;
        canvas.setPointerCapture(e.pointerId);
      });
      canvas.addEventListener("pointermove", (e) => {
        if (!drag) return;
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
        e.preventDefault();
        this.userAdjusted = true;
        this.dist = Math.max(3, Math.min(80,
          this.dist * (e.deltaY > 0 ? 1.1 : 0.9)));
        this.draw();
      }, { passive: false });
    }
    pick(e) {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      // Front-most faces were drawn last.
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

  /* Build rack layout from device records. Rooms side by side along x,
     rows along z, racks along x within a row. */
  function layout(records, catalogue) {
    const rooms = new Map();
    for (const rec of records) {
      const roomName = rec.room || "Unassigned room";
      if (!rooms.has(roomName)) rooms.set(roomName, new Map());
      const rows = rooms.get(roomName);
      const rowName = rec.row || "A";
      if (!rows.has(rowName)) rows.set(rowName, new Map());
      const racks = rows.get(rowName);
      const rackName = rec.rack || "Unassigned rack";
      if (!racks.has(rackName)) {
        racks.set(rackName, { room: roomName, row: rowName,
          rack: rackName, height: rec.rack_height || 42, devices: [], placeholder: false });
      }
      const rack = racks.get(rackName);
      if (rec.placeholder) rack.placeholder = true;
      if (rec.rack_height) rack.height = rec.rack_height;
      rack.devices.push({ ...rec,
        color: catalogue?.[rec.device_type]?.color });
    }
    const out = [];
    let roomX = 0;
    for (const rows of rooms.values()) {
      let maxRowWidth = 0, z = 0;
      for (const racks of rows.values()) {
        let x = roomX;
        for (const rack of racks.values()) {
          rack.x = x; rack.z = z;
          out.push(rack);
          x += RACK_W + 0.12;
        }
        maxRowWidth = Math.max(maxRowWidth, x - roomX);
        z += RACK_D + 1.4;
      }
      roomX += maxRowWidth + 2.2;
    }
    return out;
  }

  window.Twin3D = { Twin, layout };
})();
