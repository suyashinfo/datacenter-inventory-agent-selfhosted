"""Resume v3 after runtime restart killed training; then evaluate."""
import os, torch
from ultralytics import YOLO
torch.set_num_threads(3)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
model = YOLO("runs/detect/training-data/runs/yolo11n-10class-v3/weights/last.pt")
model.train(resume=True)
print("TRAINING DONE (resumed)", flush=True)
best = YOLO("runs/detect/training-data/runs/yolo11n-10class-v3/weights/best.pt")
for label, data, split, sz in (
    ("val-all-512", "training-data/yolo-v3/data.yaml", "val", 512),
    ("val-all-640", "training-data/yolo-v3/data.yaml", "val", 640),
    ("val-orig38-512", "training-data/yolo-v3-origval/data.yaml", "val", 512),
    ("val-orig38-640", "training-data/yolo-v3-origval/data.yaml", "val", 640),
    ("test-512", "training-data/yolo-v3/data.yaml", "test", 512)):
    m = best.val(data=data, split=split, imgsz=sz, batch=16, workers=0,
                 device="cpu", verbose=False)
    print(f"[{label}] mAP50={m.box.map50:.4f} mAP50-95={m.box.map:.4f} "
          f"P={m.box.mp:.4f} R={m.box.mr:.4f}", flush=True)
    for i, ap in enumerate(m.box.ap50):
        print(f"[{label}] {best.names[m.box.ap_class_index[i]]}: AP50={ap:.4f}", flush=True)
