"""v3 retrain: warm-start from v2 best, expanded+cleaned PDU/Battery data.
YOLO11n, 512, batch 16, 45 epochs, lr0 0.005 cosine, mosaic 0.5, seed 42.
Val/test identical to v2. Also evaluates best at imgsz 640 (export option).
"""
import os, time, torch
from ultralytics import YOLO
torch.set_num_threads(3)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
t0 = time.time()
model = YOLO("runs/detect/training-data/runs/yolo11n-10class/weights/best.pt")
model.train(data="training-data/yolo-v3/data.yaml", epochs=45, patience=15,
  imgsz=512, batch=16, workers=0, device="cpu", seed=42, deterministic=True,
  lr0=0.005, cos_lr=True, warmup_epochs=2, mosaic=0.5, close_mosaic=8,
  mixup=0.0, fliplr=0.5, flipud=0.0, degrees=0.0, translate=0.1, scale=0.5,
  hsv_h=0.015, hsv_s=0.5, hsv_v=0.4, save_period=5,
  project="training-data/runs", name="yolo11n-10class-v3", exist_ok=True,
  plots=True, val=True, verbose=True)
print(f"TRAINING DONE in {(time.time()-t0)/60:.1f} min", flush=True)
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
