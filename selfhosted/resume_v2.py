import time, torch
from ultralytics import YOLO
torch.set_num_threads(2)
t0=time.time()
model=YOLO("runs/detect/training-data/runs/yolo11n-10class/weights/last.pt")
model.train(resume=True)
print(f"RESUME TRAINING DONE in {(time.time()-t0)/60:.1f} min")
best=YOLO("runs/detect/training-data/runs/yolo11n-10class/weights/best.pt")
for label,data,split in (("val-all","training-data/yolo-v2/data.yaml","val"),
                         ("val-orig38","training-data/yolo-v2-origval/data.yaml","val"),
                         ("test","training-data/yolo-v2/data.yaml","test")):
    m=best.val(data=data,split=split,imgsz=512,batch=16,workers=0,device="cpu",verbose=False)
    print(f"[{label}] mAP50={m.box.map50:.4f} mAP50-95={m.box.map:.4f} P={m.box.mp:.4f} R={m.box.mr:.4f}")
    for i,ap in enumerate(m.box.ap50):
        print(f"[{label}] {best.names[m.box.ap_class_index[i]]}: AP50={ap:.4f}")
