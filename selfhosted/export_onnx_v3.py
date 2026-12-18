"""Export 11-class v3 weights to ONNX + model.json with measured metrics."""
import json, os, shutil
from ultralytics import YOLO
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BEST=os.path.join(ROOT,"runs/detect/training-data/runs/yolo11n-10class-v3/weights/best.pt")
CLASSES=["Server","Network switch","Router","Firewall","Patch panel",
 "Rack cabinet","Empty rack space","HVAC unit","PDU","Battery string","UPS"]
model=YOLO(BEST)
path=model.export(format="onnx",imgsz=512,opset=17,simplify=True,dynamic=False,half=False)
dst=os.path.join(ROOT,"assets/model/dcia-yolo11n.onnx")
shutil.move(path,dst)
print("onnx MB",round(os.path.getsize(dst)/1048576,2))
def metrics(data,split):
    m=YOLO(BEST).val(data=data,split=split,imgsz=512,batch=16,workers=0,device="cpu",verbose=False)
    return {"map50":round(float(m.box.map50),4),"map50_95":round(float(m.box.map),4),
      "precision":round(float(m.box.mp),4),"recall":round(float(m.box.mr),4),
      "per_class_ap50":{CLASSES[m.box.ap_class_index[i]]:round(float(ap),4)
                        for i,ap in enumerate(m.box.ap50)}}
meta={"name":"dcia-yolo11n","architecture":"YOLO11n (Ultralytics), warm-started from v2 weights",
 "imgsz":512,"classes":CLASSES,"confidenceThreshold":0.25,
 "training":{"images":1014,"train":845,"val":134,
  "sources":"acig/rack-scanner + sample-qfbjl/rack-analyzer-box; yess-workspace-jjb25/smart-estate-hvac (air_conditioner class only); LibreYOLO/cables-nl42k Roboflow-100 (PDU, Batterie, cleaned, full pool); user-supplied battery/UPS/rack photos manually annotated (tier-level Battery string, UPS), held-out photos excluded from training. Public sources CC BY 4.0.",
  "epochs":45,"input":"512x512"},
 "metrics":{"val":metrics(os.path.join(ROOT,"training-data/yolo-v3/data.yaml"),"val"),
            "val_original_38":metrics(os.path.join(ROOT,"training-data/yolo-v3-origval/data.yaml"),"val"),
            "test":metrics(os.path.join(ROOT,"training-data/yolo-v3/data.yaml"),"test")}}
json.dump(meta,open(os.path.join(ROOT,"assets/model/model.json"),"w"),indent=2)
print(json.dumps(meta["metrics"],indent=2))
