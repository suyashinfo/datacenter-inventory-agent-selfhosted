"""Build 10-class YOLO dataset: original 7 + HVAC unit, PDU, Battery string.

Sources (human-labelled, CC BY 4.0):
- Original 295-image manifest (acig/rack-scanner, sample-qfbjl/rack-analyzer-box)
  via training-data/yolo (same train/val/test split as the 7-class model).
- HVAC: yess-workspace-jjb25/smart-estate-hvac v1, class air_conditioner only
  (dusty_ac/moldy_ac/air_vent boxes are dust/mould patches and vents, excluded).
- PDU/Battery: LibreYOLO/cables-nl42k (Roboflow-100), classes PDU and
  Batterie. PCU DC (rectifier proxy) and PSU boxes inspected visually and
  rejected: boxes sit on handles/edges, not the units.
Caps keep CPU training feasible and classes balanced. Seed 42.
"""
import collections, glob, json, os, random, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLASSES = ["Server", "Network switch", "Router", "Firewall", "Patch panel",
           "Rack cabinet", "Empty rack space", "HVAC unit", "PDU",
           "Battery string"]
OUT = os.path.join(ROOT, "training-data", "yolo-v2")
random.seed(42)
counts = collections.Counter()
boxes = collections.Counter()

def add(split, src_img, label_lines, prefix):
    img_dir = os.path.join(OUT, "images", split)
    lbl_dir = os.path.join(OUT, "labels", split)
    os.makedirs(img_dir, exist_ok=True); os.makedirs(lbl_dir, exist_ok=True)
    name = prefix + os.path.basename(src_img)
    dst = os.path.join(img_dir, name)
    if os.path.lexists(dst): os.remove(dst)
    os.symlink(os.path.abspath(src_img), dst)
    with open(os.path.join(lbl_dir, os.path.splitext(name)[0] + ".txt"), "w") as f:
        f.write("\n".join(label_lines) + "\n")
    counts[split] += 1
    for l in label_lines: boxes[(split, CLASSES[int(l.split()[0])])] += 1

if os.path.exists(OUT): shutil.rmtree(OUT)

# Original 7-class data, identical split.
for split in ("train", "val", "test"):
    for img in sorted(glob.glob(os.path.join(ROOT, "training-data/yolo/images", split, "*"))):
        lbl = os.path.join(ROOT, "training-data/yolo/labels", split,
                           os.path.splitext(os.path.basename(img))[0] + ".txt")
        lines = [l for l in open(lbl).read().splitlines() if l.strip()]
        add(split, img, lines, "")

# HVAC: air_conditioner (source class 0) -> 7
for src_split, split, cap in (("train", "train", 200), ("valid", "val", 40)):
    cand = []
    for lf in glob.glob(os.path.join(ROOT, "training-data/smart-estate-hvac", src_split, "labels/*.txt")):
        lines = [l for l in open(lf).read().splitlines() if l.strip() and l.split()[0] == "0"]
        if lines: cand.append((lf, lines))
    random.shuffle(cand)
    for lf, lines in cand[:cap]:
        base = os.path.splitext(os.path.basename(lf))[0]
        imgs = glob.glob(os.path.join(ROOT, "training-data/smart-estate-hvac", src_split, "images", base + ".*"))
        if not imgs: continue
        add(split, imgs[0], ["7 " + " ".join(l.split()[1:5]) for l in lines], "hvac-")

# Cables: Batterie (3) -> 9, PDU (8) -> 8 with area filter for PDU junk boxes.
sel = json.load(open(os.path.join(ROOT, "training-data/cables-nl42k/selected.json")))
for src_split, split, caps in (("train", "train", {8: 110, 3: 80}),
                               ("valid", "val", {8: 40, 3: 40})):
    names = sel[src_split][:]
    random.shuffle(names)
    taken = collections.Counter(); chosen = []
    for n in names:
        lf = os.path.join(ROOT, "training-data/cables-nl42k", src_split, "labels", n + ".txt")
        lines = []
        for l in open(lf):
            p = l.split()
            if not p: continue
            cls = int(p[0])
            if cls == 8 and float(p[3]) * float(p[4]) >= 0.02:
                lines.append("8 " + " ".join(p[1:5]))
            elif cls == 3:
                lines.append("9 " + " ".join(p[1:5]))
        batt=[l for l in lines if l.startswith("9 ")]
        if len(batt)>4:
            lines=[l for l in lines if not l.startswith("9 ")]+random.sample(batt,4)
        if not lines: continue
        cls_present = {int(l.split()[0]) for l in lines}
        src_cls = {8 if c == 8 else 3 for c in cls_present}
        if all(taken[c] >= caps[c] for c in src_cls): continue
        for c in src_cls: taken[c] += 1
        chosen.append((n, lines))
    for n, lines in chosen:
        img = os.path.join(ROOT, "training-data/cables-nl42k", src_split, "images", n + ".jpg")
        if os.path.exists(img): add(split, img, lines, "cables-")

with open(os.path.join(OUT, "data.yaml"), "w") as f:
    f.write(f"path: {OUT}\ntrain: images/train\nval: images/val\ntest: images/test\n")
    f.write("names:\n" + "".join(f"  {i}: {c}\n" for i, c in enumerate(CLASSES)))
# Original-only validation yaml for regression check on the same 38 images.
orig_val = os.path.join(ROOT, "training-data", "yolo-v2-origval")
os.makedirs(orig_val, exist_ok=True)
with open(os.path.join(orig_val, "data.yaml"), "w") as f:
    f.write(f"path: {OUT}\ntrain: images/train\nval: ../yolo/images/val\ntest: images/test\n")
    f.write("names:\n" + "".join(f"  {i}: {c}\n" for i, c in enumerate(CLASSES)))
print("images:", dict(counts))
for split in ("train", "val", "test"):
    print(split, {c: boxes[(split, c)] for c in CLASSES})
