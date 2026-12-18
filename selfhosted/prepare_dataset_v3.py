"""Build v3 dataset. Same val/test as v2 (comparability); train expanded+cleaned.

Why v2 PDU/Battery were weak (audit Dec 17):
- cables-nl42k boxes are inconsistent: tight unit vs whole cabinet vs sliver,
  nested duplicates (montage inspection).
- v2 capped Battery at 4 boxes/image and area-filtered PDU boxes, leaving
  visible unlabelled instances that train as background (false negatives).
- Most of the downloaded pool was unused: PDU 222 train images (used 110),
  Battery 250 (used 80).
v3: use full pool, drop junk boxes only, keep every remaining instance.
Cleaning rules (both classes): drop tiny/sliver, scene-sized, extreme aspect;
dedupe IoU>0.85 (keep smaller); drop a box that contains another same-class
box (containment>0.85) with >3x its area (cabinet-around-unit boxes).
"""
import collections, glob, json, os, random, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLASSES = ["Server", "Network switch", "Router", "Firewall", "Patch panel",
           "Rack cabinet", "Empty rack space", "HVAC unit", "PDU",
           "Battery string", "UPS"]
OUT = os.path.join(ROOT, "training-data", "yolo-v3")
V2 = os.path.join(ROOT, "training-data", "yolo-v2")
random.seed(42)
counts = collections.Counter(); boxes = collections.Counter()
dropped = collections.Counter()

def add(split, src_img, label_lines, prefix):
    img_dir = os.path.join(OUT, "images", split)
    lbl_dir = os.path.join(OUT, "labels", split)
    os.makedirs(img_dir, exist_ok=True); os.makedirs(lbl_dir, exist_ok=True)
    name = prefix + os.path.basename(src_img)
    dst = os.path.join(img_dir, name)
    if os.path.lexists(dst): os.remove(dst)
    os.symlink(os.path.abspath(src_img), dst)
    with open(os.path.join(lbl_dir, os.path.splitext(name)[0] + ".txt"), "w") as f:
        f.write("\n".join(label_lines) + ("\n" if label_lines else ""))
    counts[split] += 1
    for l in label_lines: boxes[(split, CLASSES[int(l.split()[0])])] += 1

def iou(a, b):
    ax1, ay1, ax2, ay2 = a[0]-a[2]/2, a[1]-a[3]/2, a[0]+a[2]/2, a[1]+a[3]/2
    bx1, by1, bx2, by2 = b[0]-b[2]/2, b[1]-b[3]/2, b[0]+b[2]/2, b[1]+b[3]/2
    ix = max(0, min(ax2, bx2)-max(ax1, bx1)); iy = max(0, min(ay2, by2)-max(ay1, by1))
    inter = ix*iy; union = a[2]*a[3] + b[2]*b[3] - inter
    return inter/union if union else 0, (inter/(b[2]*b[3]) if b[2]*b[3] else 0)

def clean(cls_name, raw):
    """raw: list of (x,y,w,h). Returns kept list."""
    lim = {"PDU": dict(amin=0.002, amax=0.65, asp=(0.08, 12), wmin=0.02, hmin=0.015),
           "Battery string": dict(amin=0.0015, amax=0.50, asp=(0.12, 2.5), wmin=0.015, hmin=0.02)}[cls_name]
    keep = []
    for b in raw:
        x, y, w, h = b; area = w*h; asp = w/h if h else 99
        if area < lim["amin"] or w < lim["wmin"] or h < lim["hmin"]:
            dropped[(cls_name, "tiny/sliver")] += 1; continue
        if area > lim["amax"]:
            dropped[(cls_name, "scene-sized")] += 1; continue
        if asp < lim["asp"][0] or asp > lim["asp"][1]:
            dropped[(cls_name, "extreme aspect")] += 1; continue
        keep.append(b)
    # dedupe near-identical, keep smaller
    keep.sort(key=lambda b: b[2]*b[3])
    out = []
    for b in keep:
        if any(iou(b, o)[0] > 0.85 for o in out):
            dropped[(cls_name, "duplicate")] += 1; continue
        out.append(b)
    # drop cabinet-around-unit boxes
    final = []
    for b in out:
        bad = False
        for o in out:
            if o is b: continue
            if b[2]*b[3] > 3*o[2]*o[3] and iou(b, o)[1] > 0.85:
                bad = True; break
        if bad: dropped[(cls_name, "contains-unit")] += 1
        else: final.append(b)
    return final

if os.path.exists(OUT): shutil.rmtree(OUT)

# Val/test identical to v2.
for split in ("val", "test"):
    for img in sorted(glob.glob(os.path.join(V2, "images", split, "*"))):
        lbl = os.path.join(V2, "labels", split,
                           os.path.splitext(os.path.basename(img))[0] + ".txt")
        lines = [l for l in open(lbl).read().splitlines() if l.strip()]
        add(split, os.path.realpath(img), lines, "")
        # preserve original filename exactly
        # (add() used basename of realpath; rename if needed)
        made = os.path.join(OUT, "images", split, os.path.basename(os.path.realpath(img)))
        want = os.path.join(OUT, "images", split, os.path.basename(img))
        if made != want:
            os.rename(made, want)
            os.rename(os.path.join(OUT, "labels", split, os.path.splitext(os.path.basename(made))[0] + ".txt"),
                      os.path.join(OUT, "labels", split, os.path.splitext(os.path.basename(want))[0] + ".txt"))

# Original 7-class train, identical.
for img in sorted(glob.glob(os.path.join(ROOT, "training-data/yolo/images/train/*"))):
    lbl = os.path.join(ROOT, "training-data/yolo/labels/train",
                       os.path.splitext(os.path.basename(img))[0] + ".txt")
    add("train", img, [l for l in open(lbl).read().splitlines() if l.strip()], "")

# HVAC train expanded 87 -> up to 150 images.
cand = []
for lf in glob.glob(os.path.join(ROOT, "training-data/smart-estate-hvac/train/labels/*.txt")):
    lines = [l for l in open(lf).read().splitlines() if l.strip() and l.split()[0] == "0"]
    if lines: cand.append((lf, lines))
random.shuffle(cand)
for lf, lines in cand[:150]:
    base = os.path.splitext(os.path.basename(lf))[0]
    imgs = glob.glob(os.path.join(ROOT, "training-data/smart-estate-hvac/train/images", base + ".*"))
    if imgs: add("train", imgs[0], ["7 " + " ".join(l.split()[1:5]) for l in lines], "hvac-")

# Cables full train pool, cleaned, no instance caps.
sel = json.load(open(os.path.join(ROOT, "training-data/cables-nl42k/selected.json")))
used = 0
for n in sel["train"]:
    lf = os.path.join(ROOT, "training-data/cables-nl42k/train/labels", n + ".txt")
    img = os.path.join(ROOT, "training-data/cables-nl42k/train/images", n + ".jpg")
    if not (os.path.exists(lf) and os.path.exists(img)): continue
    raw = {8: [], 9: []}
    for l in open(lf):
        p = l.split()
        if not p: continue
        if int(p[0]) == 8: raw[8].append(tuple(map(float, p[1:5])))
        elif int(p[0]) == 3: raw[9].append(tuple(map(float, p[1:5])))
    lines = []
    for cls, name in ((8, "PDU"), (9, "Battery string")):
        for b in clean(name, raw[cls]):
            lines.append(f"{cls} {b[0]:.6f} {b[1]:.6f} {b[2]:.6f} {b[3]:.6f}")
    if lines:
        add("train", img, lines, "cables-"); used += 1
print("cables train images used:", used)

# User-supplied battery-room photos (Suyash, Dec 17): v2 max battery conf 0.19
# on these. Manually annotated by inspection, Battery string = one rack tier.
# Images 1/3/4 train (oversampled x15), 2/5 held out for before/after proof.
# Not published in repo; referenced from ~/workspace/user/files only.
USER = os.path.join(ROOT, "..", "user", "files")
tier_boxes = {
 "DEB604CF-516A-47C3-986C-8A7B2D1C6749-photo-FDE4CD5F-014F-4420-A53F-89262676BF03.jpg":
   [(0.315,0.27,0.675,0.42),(0.315,0.43,0.675,0.58),(0.315,0.58,0.675,0.73),
    (0.315,0.74,0.675,0.93),(0.80,0.28,0.915,0.40),(0.80,0.42,0.915,0.55),
    (0.80,0.56,0.915,0.68),(0.085,0.33,0.20,0.45),(0.085,0.46,0.20,0.57),
    (0.085,0.58,0.20,0.68)],
 "ACCB763E-C62F-441F-9707-1E3CD8F3DFF9-photo-6CE5AA63-066C-4307-868D-3905DE50ABD8.jpg":
   [(0.02,0.0,1.0,0.44),(0.02,0.50,1.0,0.98)],
 "EF73B7AE-956F-4DA6-9B12-4FE57C1E729F-photo-36FF2555-B436-4443-9190-D44CC33AA94F.jpg":
   [(0.02,0.05,0.60,0.30),(0.02,0.33,0.60,0.58),(0.02,0.60,0.60,0.85),
    (0.02,0.85,0.60,1.0)],
}
for fname, boxes_xyxy in tier_boxes.items():
    lines = [f"9 {(x1+x2)/2:.6f} {(y1+y2)/2:.6f} {x2-x1:.6f} {y2-y1:.6f}"
             for x1, y1, x2, y2 in boxes_xyxy]
    for rep in range(15):
        add("train", os.path.join(USER, fname), lines, f"userbatt{rep}-")


# Second user batch (Dec 17): battery/UPS/rack photos, manually annotated.
# Classes: 9 Battery string (tier), 10 UPS, 0 Server, 4 Patch panel.
# Held out: u5 rack UPS, u9 UniFi rack (plus battery imgs 2/5 from batch 1).
user_boxes = {
 "8B1555B5-807B-4E9B-AE0E-0B3B0B7DF0B1-photo-E5C6B0A5-B80B-4A2B-AD51-E3C89A4E73DE.jpg":
   [(9,.13,.13,.36,.45),(9,.13,.52,.36,.78),(9,.13,.78,.36,.99),
    (9,.36,.13,.58,.45),(9,.36,.52,.58,.78),(9,.36,.78,.58,.99),
    (9,.60,.24,.97,.44),(9,.60,.47,.97,.72)],
 "99A29BD0-F37E-44C2-A7C9-80D78C5A709F-photo-B6998431-7C7D-4EC5-B757-C3A8B00F1FE6.jpg":
   [(10,0,.27,.16,1.0),(10,.16,.27,.32,.99),(10,.32,.28,.45,.97),
    (10,.45,.29,.56,.95),(10,.56,.30,.65,.93),(10,.65,.31,.73,.91),
    (10,.73,.32,.80,.89),(10,.80,.33,.86,.87)],
 "516FA036-91A7-455A-AB17-02B3BE02892A-photo-23FC90A7-ADDF-40D8-8DF0-7D043FA62324.jpg":
   [(10,.42,.12,.62,.35),(9,.42,.36,.62,.44),(9,.42,.44,.62,.52),
    (9,.42,.54,.62,.62),(9,.42,.62,.62,.70),(9,.65,.36,.92,.48),
    (9,.65,.64,.92,.76),(9,.65,.76,.92,.88)],
 "E2FD5F58-A2E6-44EA-924F-CA4B9AF572AE-photo-4E04FFC7-FE43-4785-BF22-E55C53F9F79E.jpg":
   [(9,0,.40,.60,1.0)],
 "123980FA-DA3B-4364-8F42-ED906EF46D59-photo-160A3C4F-7E6B-4949-9D94-104F3981EAB4.jpg":
   [(4,.25,.10,.75,.18),(10,.28,.32,.78,.40),(0,.27,.45,.75,.68)],
 "2F3E75C5-600D-4E8E-9806-0DFE50E67DAC-photo-2D579491-DD5F-48E1-A0B5-923C0B013000.jpg":
   [(0,.08,.40,.45,.60),(0,.52,.40,.85,.62),(10,.52,.78,.82,.88)],
 "00EF1E07-9609-41D0-BC43-B98D65BDFA7D-photo-80683D38-F8C3-4702-B8F2-71C9E03F17EE.jpg":
   [(0,.16,.13,.62,.47),(10,.19,.57,.58,.62)],
 "B08D2123-F0D4-4AA3-8FDD-0CCAEE5B65AF-photo-EEA4EC8E-2FBB-43F6-8498-98BB12E032DB.jpg":
   [(0,.28,.42,.78,.55),(10,.30,.84,.75,.95)],
}
for fname, bl in user_boxes.items():
    lines = [f"{c} {(x1+x2)/2:.6f} {(y1+y2)/2:.6f} {x2-x1:.6f} {y2-y1:.6f}"
             for c, x1, y1, x2, y2 in bl]
    for rep in range(10):
        add("train", os.path.join(USER, fname), lines, f"user2-{rep}-")

with open(os.path.join(OUT, "data.yaml"), "w") as f:
    f.write(f"path: {OUT}\ntrain: images/train\nval: images/val\ntest: images/test\n")
    f.write("names:\n" + "".join(f"  {i}: {c}\n" for i, c in enumerate(CLASSES)))
orig_val = os.path.join(ROOT, "training-data", "yolo-v3-origval")
os.makedirs(orig_val, exist_ok=True)
with open(os.path.join(orig_val, "data.yaml"), "w") as f:
    f.write(f"path: {OUT}\ntrain: images/train\nval: ../yolo/images/val\ntest: images/test\n")
    f.write("names:\n" + "".join(f"  {i}: {c}\n" for i, c in enumerate(CLASSES)))
print("images:", dict(counts))
for split in ("train", "val", "test"):
    print(split, {c: boxes[(split, c)] for c in CLASSES})
print("dropped:", dict(dropped))
