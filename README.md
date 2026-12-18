# Data Centre Inventory Agent

Build an inventory database of **all active and passive elements** of a data
centre or central office transport hub — servers, switches, routers, optical
transport shelves, patch panels, PDUs, UPS, rectifiers, battery strings,
racks, blanking panels, cable trays, HVAC units, power distribution, and
empty rack space — from **pictures and videos** of rack front/back, HVAC,
and power plant.

Detection runs **self-hosted, in the visitor's browser**: a YOLO11n model
trained on our own labelled dataset, exported to ONNX, executed by ONNX
Runtime Web (WASM) from files shipped in this repo. No API key, no server,
no per-image cost, and client images never leave the device (see
[SECURITY.md](SECURITY.md)). A [Roboflow Workflow](https://roboflow.com/workflows)
remains available as an optional engine for visitors with their own key.

This repo provides two front ends over the same class taxonomy:

1. **Web UI** (`index.html` + `assets/`) — static, no build step, designed
   for GitHub Pages or private intranet hosting. Tag captures by site /
   room / row / rack / view, upload photos or a walkthrough video (frames
   extracted in the browser), run detection, review annotated results, and
   export the accumulated inventory as Excel, CSV, or JSON. The Excel
   **Devices** sheet and the CSV use the 20-field device layout (Room,
   Rack, Record, Face, Device ID, Parent device, Bay, Start U, Height U,
   Device type, Vendor, Model, Serial, Asset tag, Hostname, Other labels,
   Source, AI confidence, Status, Review date); Excel also carries a
   Summary sheet with counts per device type and a **Space and capacity**
   sheet with per-room aggregates (Room, Rack, Record, Total U, U used,
   Occupancy, Empty racks, Racks under 25%, Racks over 80%, Largest free
   block (U), Room area, modelled (m², indicative), Rack footprint
   (m², 0.6 m² per rack)). Rack count is the distinct rack tags in the
   room, falling back to one rack per source capture when rack tags are
   missing. Total U sums tagged rack heights (default 42U); U used sums
   Height U of rack-mounted devices excluding Rack cabinet and Empty
   rack space, capped per rack at rack height; Occupancy is U used /
   Total U as a percent. Empty racks count in Racks under 25%. Largest
   free block is an estimate from device U positions/heights and Empty
   rack space detections. Rack footprint is racks × 0.6 m². Room area
   uses the optional Room area (m²) tag when entered; otherwise it is
   modelled as footprint / 0.30 and is indicative only, not measured.
   Excel also carries **Cabling** (one row per Room + Rack + Face: Room,
   Rack, Record, Face, Cable observations, Cable-management rating,
   Cables seen (colour ~count), Active devices, With legible label,
   Labelled %, Label observations) and **Anomalies** (Room, Rack,
   Record, U range, Anomaly, Severity, Observation (AI, on the photo),
   Photo face, Photo ID, Recommendation, AI kind) sheets. Cabling
   active-device, legible-label, and labelled-percent figures are
   computed from detections and OCR label text; Label observations is 1
   when a capture had OCR text but no active device matched it, else 0.
   The detector has no cable class, and pixel colour share does not map
   to cable counts (validated on test images: saturated blue was 7.3%
   of pixels from about four cables, and grey/white is equipment and
   walls), so Cables seen is left blank for manual entry, Cable
   observations defaults to 0, and the cable-management rating is
   "not assessed". Anomalies are evidence-based findings only
   (low-confidence detections, unlabelled active devices, large empty
   rack space, rack occupancy over 80% or under 25%, missing location
   tags). Loose-cabling anomaly detection needs a dedicated model and
   labelled site photos and is not claimed. Works on phone and
   desktop. All runtime assets (ONNX Runtime, Tesseract.js OCR, fonts) are
   bundled in `assets/vendor/` — zero external network calls in
   self-hosted mode, enforced by a strict Content-Security-Policy.
2. **Python CLI** (`datacenter_inventory/`) — ingest an image, a folder, or
   a video into a **SQLite inventory database** (`site > room > row > rack >
   asset`), then list, report, and export.

## Architecture

```
photos / video ──► tagging (site/room/row/rack/view)
                        │
                        ▼
        Self-hosted model (default): YOLO11n ONNX in-browser
        assets/model/dcia-yolo11n.onnx via ONNX Runtime Web (WASM)
        + Tesseract.js OCR for label text, all bundled locally
        ── or, optional engine: Roboflow Workflow (visitor's key) ──
                        │
                        ▼
        de-duplication (IoU) · taxonomy mapping (active/passive)
        U-position estimate from box geometry · low-confidence flagging
                        │
              ┌─────────┴──────────┐
              ▼                    ▼
     Web inventory table     SQLite database
     CSV / JSON export       list / report / export
```

The class taxonomy lives in one file, [`taxonomy.json`](taxonomy.json), read
by both the web UI and the Python package. Class names there should match
the labels your Roboflow model/workflow emits; per-class `aliases` absorb
label variants from different models.

Engine settings live in exactly one place per front end:
[`assets/config.js`](assets/config.js) for the web UI (default engine,
model path, classes, optional Roboflow workspace/workflow) and
`datacenter_inventory/config.py` (overridable by environment variables) for
the CLI.

## Quick start: web UI

Open `index.html` from any static host (or GitHub Pages, see below).

1. **Connect** — the self-hosted model is selected by default; click
   *Load self-hosted model* (or just run: it loads on first use, downloads
   once, then is browser-cached). No API key. Alternatively switch to the
   Roboflow engine and paste your own API key; it is stored only in your
   browser's `localStorage` and sent only to Roboflow. Switching engines
   reloads the page so the Content-Security-Policy matches the engine
   (strict `connect-src 'self'` for self-hosted; see SECURITY.md).
2. **Tag & upload** — set site / room / row / rack ID / view
   (front, back, HVAC, power, room), then drop in photos or video. Change
   tags between uploads to label each rack and view correctly.
3. **Run inventory** — each capture is analysed on-device (self-hosted)
   or sent to the workflow (Roboflow engine); detection boxes are drawn,
   items accumulate into one
   inventory table with class, category, U-position estimate, and
   confidence. Overlapping detections are de-duplicated; items below the
   review threshold are flagged **needs review** for human confirmation.
   When a batch finishes, **Clear captures & load next batch** removes the
   photo cards (inventory and review are kept); individual photos can be
   removed, and **Reset session** clears captures, inventory, review and
   reference files after confirmation.
4. **Review & approval, twin, baseline** — approve, edit or reject every
   suggestion; check the 3D twin; import baseline/manual-check files.
5. **Report & export** — final Excel (seven sheets in one file), CSV or
   JSON from approved items, after review. While items are pending,
   export is held with a pending count; ticking **Draft report** exports
   immediately with pending items included and the file marked draft.
   **Export training data** in the same step packages approved and
   corrected items as labelled images for the next training round.
   The app always opens empty. If inventory from a previous visit is
   stored on the device, it is offered as **Resume previous session**
   and is loaded only when selected; **Discard and start empty**
   removes it.

A **Load sample data** button fills the table with clearly labelled demo
rows so you can see the layout. Sample data loads only when that button
is selected, never on open. Sample rows are not real detections.

## Self-hosted model

- **Architecture:** YOLO11n (Ultralytics), fine-tuned from COCO weights,
  exported to ONNX (`assets/model/dcia-yolo11n.onnx`, 512x512 input),
  run in-browser by ONNX Runtime Web (WASM). Chosen over RF-DETR/YOLO11s
  because it trains and runs acceptably on CPU-only hardware.
- **Classes (11 trained):** Server, Network switch, Router, Firewall,
  Patch panel, Rack cabinet, Empty rack space, HVAC unit, PDU,
  Battery string, UPS. Rectifier is not included: candidate public label
  boxes (PCU DC / PSU in cables-nl42k) were inspected and rejected as
  misplaced. Remaining taxonomy classes (UPS, optical shelf, storage,
  rectifier, blanking panel, cable manager/tray, KVM, power panel) need
  labelled site photos; they are not detected by the shipped model.
- **Training data (v3):** 845 train / 134 validation images, human-labelled,
  no automatic labelling: `acig/rack-scanner` +
  `sample-qfbjl/rack-analyzer-box` (original 7 classes, same split);
  `yess-workspace-jjb25/smart-estate-hvac` v1 (air_conditioner only);
  `LibreYOLO/cables-nl42k` Roboflow-100 full PDU/Batterie pool, cleaned
  (junk/sliver/scene-sized/nested boxes dropped, no instance caps);
  plus user-supplied battery/UPS/rack photos manually annotated
  (Battery string = one rack tier; UPS added as 11th class), with
  held-out photos excluded from training. Public sources CC BY 4.0.
  HVAC examples are mostly wall/split AC units, not CRAH/CRAC plant.
- **Metrics v3 (exact shipped weights, Dec 2026):** validation
  (134 images, same split as v2) **mAP@50 0.729** (v2: 0.719),
  mAP@50-95 0.546, precision 0.685, recall 0.797. Per-class AP@50:
  Server 0.981, Firewall 0.955, Router 0.934, HVAC unit 0.915,
  Patch panel 0.901, Network switch 0.857, Empty rack space 0.759,
  Rack cabinet 0.613, PDU 0.215, Battery string 0.162 (UPS has no
  validation instances; measured on held-out user photos instead).
  Original 7 classes on the original 38-image split: **0.858**
  (v2: 0.830). PDU/Battery validation AP remains low because the
  public validation boxes are inconsistent (unit vs cabinet vs sliver);
  on held-out user battery-room photos the model now detects Battery
  string at 0.57-0.68 confidence where v2 scored at most 0.19, and
  UPS at 0.83-0.94 on training-domain cabinets. Full detail in
  `assets/model/model.json`.
- **Reproduce:** `selfhosted/prepare_dataset_v3.py` builds the dataset;
  `selfhosted/train_v3.py` trains (CPU, 45 epochs, warm-started from v2;
  `resume_v3.py` resumes after interruption);
  `selfhosted/export_onnx_v3.py` exports ONNX + `model.json`;
  `selfhosted/verify_onnx.py` checks the ONNX file with onnxruntime.
- **Licences:** Ultralytics YOLO is **AGPL-3.0**; the trained weights and
  this tool's use of them must comply with AGPL-3.0 (or an Ultralytics
  enterprise licence) — see the licence note at the end of this README.
  Bundled vendor assets keep their own licences in
  `assets/vendor/licenses/` (ONNX Runtime MIT, Tesseract.js Apache-2.0,
  PeerJS MIT, HLS.js Apache-2.0, Inter OFL).

## Quick start: Python CLI

Requires Python 3.10+. The core CLI uses only the standard library; video
frame sampling needs OpenCV.

```bash
pip install -r requirements.txt        # only needed for video ingest
export ROBOFLOW_API_KEY="your-key"     # never commit this

# Ingest one rack photo
python -m datacenter_inventory ingest rack_a01_front.jpg \
  --site "Dallas CO" --room "Transport Hall 1" --row A --rack A-01 --view front

# Ingest a folder of captures, or a walkthrough video (frames sampled)
python -m datacenter_inventory ingest ./captures/ --site "Dallas CO" --rack A-01 --view back
python -m datacenter_inventory ingest walkthrough.mp4 --site "Dallas CO" --view room \
  --frame-interval 2 --max-frames 60

# Inspect and export
python -m datacenter_inventory list --rack A-01
python -m datacenter_inventory report
python -m datacenter_inventory export --format csv --out inventory.csv
python -m datacenter_inventory export --format json --out inventory.json
```

Useful flags: `--db PATH` (default `inventory.db`), `--total-u 42`,
`--review-threshold 0.5`. Run `python -m datacenter_inventory --help` or
`... ingest --help` for the full list. `pip install -e .` also provides a
`datacenter-inventory` console command.

## Getting a Roboflow API key (optional engine only)

1. Create a free account at [roboflow.com](https://roboflow.com) (or use
   your existing workspace).
2. Go to **Settings → API Keys** in your workspace and copy your private
   API key.
3. Web UI: paste it into the Connect panel. CLI:
   `export ROBOFLOW_API_KEY="..."`.

Treat the key like a password. It is never stored in this repo, and the web
UI never sends it anywhere except `serverless.roboflow.com`.

## Inventory schema

SQLite tables: `sites`, `rooms`, `rows_`, `racks`, `captures`, `assets`.
Each asset row records:

| Field | Meaning |
|---|---|
| site / room / row / rack / view | Capture tags (view: front, back, hvac, power, room) |
| class / category | Canonical taxonomy class; `active` or `passive` |
| confidence | Model confidence (0–1) |
| u_position / u_height | Estimated rack unit position (U1 = bottom) and height |
| bbox_x/y/width/height | Detection box, centre format, image pixels |
| serial_text | Serial/label text if the workflow emits it |
| source_image | Capture file/frame the item came from |
| review_status | `pending`, `needs_review` (low confidence), or `confirmed` |
| created_at | Ingest timestamp (UTC) |

U-positions are **estimates from detection geometry** (rack-cabinet box if
detected, otherwise full frame height), intended for triage and review —
not a substitute for a surveyed rack elevation.

## Training roadmap

The shipped model covers 11 classes. To reach
commercial-grade accuracy on real sites:

1. **Collect site imagery** — front/back of representative racks (transport,
   IP, power), HVAC/CRAC units, UPS/rectifier/battery plant, cable trays,
   under varied lighting and angles. Video walkthroughs are a fast source;
   extract frames at 1–2 fps and de-duplicate near-identical frames.
2. **Label** — one object-detection dataset using exactly the classes in
   `taxonomy.json`. Label tight boxes per device; include
   partial/occluded examples; keep a held-out test set from a different
   site or row so metrics mean something. Client imagery used for
   training must stay inside the client's boundary (see SECURITY.md).
3. **Retrain** — `selfhosted/train.py` on CPU, or the same recipe on a
   GPU for a larger model (YOLO11s / RF-DETR) at 640-1280px input; racks
   are dense, so favour higher resolution and tiling for small devices
   (1U switches, patch panels). Track per-class precision/recall; the
   long tail will be optical shelves, rectifiers, and blanking/empty
   space.
4. **Label reading** — Tesseract.js OCR already reads capture-level label
   text in-browser; next step is per-detection crops for serials and
   asset tags into `serial_text`.
5. **Swap the model** — replace `assets/model/dcia-yolo11n.onnx` and
   `model.json` via `selfhosted/export_onnx.py`. The web UI picks it up
   unchanged; no server deploy.
6. **Close the loop** — items flagged `needs_review` in production are the
   highest-value new labels. Reviewers approve or correct them in the
   tool, then **Export training data** (Report step) packages the
   approved/corrected items as images with YOLO labels. Ingest with
   `selfhosted/ingest_feedback.py`, retrain, and version the model.

## Deployment: GitHub Pages

This repo is ready to publish as a public site:

1. Push the repository to GitHub.
2. In the repo, go to **Settings → Pages** and set **Source** to
   *Deploy from a branch*, branch `main`, folder `/ (root)`.
3. The tool is then live at
   `https://<username>.github.io/<repo-name>/` — anyone with the link can
   open it and run inventory immediately: the self-hosted model loads
   from the same site and detection happens on their device. No server,
   no key, no data leaves the visitor's browser in self-hosted mode.

For client sites, prefer private intranet/VPN or air-gapped static
hosting of this same folder — see [SECURITY.md](SECURITY.md) for the
deployment options and the CSP trade-off for opt-in external features
(Roboflow engine, phone QR signalling, CCTV/image URLs).

Note: because the site may be public, never commit a real API key. The
optional Roboflow key field is per-visitor and stored only in that
visitor's browser.

## Audit platform

- **Review and approval:** every detection starts pending. Approve, edit
  (type, U, vendor, model, serial, asset tag, hostname, room, rack) or
  reject per item, or bulk-approve above a confidence threshold. Only
  approved items form the saved inventory, the 3D twin and the report.
  A draft toggle includes pending items and marks the report as draft.
  Project export/import (JSON, metadata only, no images) resumes a
  session. Inventory and configuration are stored in localStorage as
  metadata only; on open the inventory starts empty and a stored
  session is restored only via **Resume previous session**.
- **3D Digital Twin:** facility scene renderer (`assets/twin3d.js`,
  hand-rolled canvas, no external library, zero external calls).
  Design follows established DCIM presentation patterns (Sunbird
  dcTrack, Nlyte, Device42): drill-down from floor to room, row,
  cabinet and device; colour-coded floor-map overlays for capacity,
  power and cooling; rack elevation views; search-and-locate on the
  floor plan. Scene model: Site, room floor plates with grid and
  dimensions, rows with labelled hot and cold aisles, rack cabinets
  (devices by Start U and Height U, free U visible), open-frame
  battery string racks with shelf tiers and battery blocks, UPS
  cabinets, HVAC units, power cabinets and generic equipment shelves.
  Views: 3D orbit, top-down floor plan, front elevation per row.
  Layers: equipment, capacity heatmap by rack occupancy, power,
  cooling, labels, anomalies. Colour by equipment type, occupancy or
  review status. Search and filter by type and status; select a room,
  aisle, asset or device for inventory details, counts, occupancy and
  pending review. Export a twin snapshot PNG; the twin summary (rooms,
  rows, assets by kind, devices, mean rack occupancy) is included in
  the Excel Summary and KPIs sheets, and project JSON preserves the
  layout (inventory plus capture tags, metadata only).
  Placement is modelled from capture tags (room, row, rack, view) and
  detected equipment type, not photogrammetry: battery, power and
  HVAC captures create their own assets even with zero approved
  detections (draft placeholders), untagged captures collect in an
  Unassigned zone, and room dimensions are indicative unless a room
  area tag is entered (then shown as entered area with modelled
  floor plate).
- **Baseline discrepancies:** import a customer baseline (Excel or CSV,
  Devices layout). Matching runs by serial, asset tag, hostname, then
  room, rack, U and type. The Discrepancies sheet lists missing, extra,
  moved and field-mismatch items with a matched count.
- **Accuracy KPIs:** import a manual-check file (or use approved items)
  for per-field accuracy on U position, type, vendor, model and serial,
  plus coverage, occupancy, labelled percentage, anomaly counts and
  data-derived recommendations on the KPIs sheet. The Excel report is
  one workbook: Summary, Devices, Space and capacity, Cabling,
  Anomalies, Discrepancies, KPIs.
- **Serial close-ups and barcode/QR:** set View to "Serial close-up";
  the code is decoded with the browser BarcodeDetector where available
  (graceful message otherwise) with label-text fallback, then attached
  to a chosen device or set as the asset tag for the next capture.
- **Correction feedback export:** the Report step's **Export training
  data** button downloads one zip for the next training round:
  `images/` for captures with approved or corrected items, YOLO
  `labels/` (class index in the fixed 11-class order, normalised
  centre/width/height from the detection box; edited type and U
  position/height are reflected), `data.yaml`, `manifest.json`
  (counts per class, approved vs corrected, source capture tags,
  model and thresholds, skipped items with reasons) and `README.txt`.
  Only approved/corrected items are labelled; pending items are
  excluded and nothing is labelled automatically. Rejected items are
  listed in the manifest as hard negatives; ticking the option also
  includes rejected-only images with empty label files. Images leave
  the device only in this explicit export, so export before clearing
  captures: approved items whose image has been cleared are skipped
  and listed in the manifest. Role-gated like the other exports.
  Ingest and split with
  `python selfhosted/ingest_feedback.py training-data-<date>.zip`,
  which validates class order and label coordinates and writes
  `training-data/feedback/` (`images/{train,val}`,
  `labels/{train,val}`, `data.yaml`) ready to merge with the existing
  dataset.
- **Platform configuration:** editable device catalogue (category,
  default height, colour), labelling conventions (device ID prefix,
  asset tag pattern) and local roles for the pilot: Admin configures
  and approves, Auditor captures, Reviewer approves and imports
  baseline, Viewer is read-only. Central accounts and a shared database
  are a later phase; this configuration is local to the device.

Honest limits remain: UPS and cabling-quality detection need labelled
site photos and are not claimed; PDU and Battery string detection is
weak on public data (see model metrics above).

## Roadmap

- **Phase 2: Android field app** — field team captures photos/videos in a
  native app and sends them directly to the tool/server for inventory.
  Not part of the current self-hosted web build.
- Retrain with labelled site imagery to cover all taxonomy classes.

## Development

```bash
python -m unittest discover -s tests -v
```

Tests run offline against a clearly labelled sample workflow response
(`tests/fixtures/mock_workflow_response.json`) via the `DCIA_MOCK_RESPONSE`
hook in the client. They cover taxonomy mapping, IoU de-duplication,
U-position estimation, mocked ingest into SQLite, and the CLI
ingest/list/report/export round trip.

## License

MIT — see [LICENSE](LICENSE) — for this repo's own code, with two
exceptions to be aware of:

- The shipped detector weights (`assets/model/dcia-yolo11n.onnx`) were
  produced with Ultralytics YOLO11, which is **AGPL-3.0** licensed.
  Ultralytics treats trained weights as subject to AGPL-3.0 unless you
  hold an Ultralytics enterprise licence. Keep that in mind before
  commercial redistribution; the training recipe in `selfhosted/` makes
  retraining with a differently-licensed architecture straightforward.
- Bundled third-party assets in `assets/vendor/` keep their own licences
  (copies in `assets/vendor/licenses/`). Training images are CC BY 4.0
  (attribution: acig/rack-scanner, sample-qfbjl/rack-analyzer-box).
