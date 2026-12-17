"""One approved retrain: 10 classes (adds HVAC unit, PDU, Battery string).
Rectifier dropped: PCU DC/PSU label boxes inspected and rejected as junk.
Recipe as 7-class model except epochs 60 (dataset 510 vs 233 train images;
CPU budget). YOLO11n, 512, batch 16, cosine LR, mosaic 0.5, seed 42.
"""
import time, torch
from ultralytics import YOLO
torch.set_num_threads(2)
t0=time.time()
model=YOLO("yolo11n.pt")
model.train(data="training-data/yolo-v2/data.yaml",epochs=60,patience=20,
  imgsz=512,batch=16,workers=0,device="cpu",seed=42,deterministic=True,
  lr0=0.01,cos_lr=True,warmup_epochs=3,mosaic=0.5,close_mosaic=10,mixup=0.0,
  fliplr=0.5,flipud=0.0,degrees=0.0,translate=0.1,scale=0.5,
  hsv_h=0.015,hsv_s=0.5,hsv_v=0.4,
  project="training-data/runs",name="yolo11n-10class",exist_ok=True,
  plots=True,val=True,verbose=True)
print(f"TRAINING DONE in {(time.time()-t0)/60:.1f} min")
best=YOLO("training-data/runs/yolo11n-10class/weights/best.pt")
for label,data,split in (("val-all","training-data/yolo-v2/data.yaml","val"),
                         ("val-orig38","training-data/yolo-v2-origval/data.yaml","val"),
                         ("test","training-data/yolo-v2/data.yaml","test")):
    m=best.val(data=data,split=split,imgsz=512,batch=16,workers=0,device="cpu",verbose=False)
    print(f"[{label}] mAP50={m.box.map50:.4f} mAP50-95={m.box.map:.4f} P={m.box.mp:.4f} R={m.box.mr:.4f}")
    for i,ap in enumerate(m.box.ap50):
        print(f"[{label}] {best.names[m.box.ap_class_index[i]]}: AP50={ap:.4f}")
