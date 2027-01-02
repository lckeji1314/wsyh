# WSYH R4.2 private adaptation from r41/models41.py 2c9185f57fd6524bf272ea1df0588f814c0f82837c1ecd3fdad3a0a5806e20ad
from pathlib import Path
from hashlib import sha256
import sys, csv, io, base64, os

HERE=Path(__file__).resolve().parent
ARCHIVE="971d7d5f223a7a808662229df1ef69893809d8457d834e6373d3854bc1782cbf"
PINS={"det":"d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
      "rec":"48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b"}
KEYS="a1c84d9bdb9ab29043c58896224d32941783eb821629618416dcb08f12886492"
RECORD="49ef53806b7a88ede967c8cacc761c8b54d1aadbb33ff3b2dc35c97b72aed774"

class Missing(RuntimeError):
    pass


def verified(path, expected, limit=24_000_000):
    if path.stat().st_size>limit:
        raise Missing("asset_too_large")
    data=path.read_bytes()
    if sha256(data).hexdigest()!=expected:
        raise Missing("digest_mismatch_"+path.name)
    return data


def record_hash(data):
    return "sha256="+base64.urlsafe_b64encode(sha256(data).digest()).decode("ascii").rstrip("=")


def load_ort():
    # Only add the approved CPU package, never process .pth hooks from a system site.
    site=Path(sys.base_prefix)/("Lib/site-packages" if os.name=="nt" else
                              f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages")
    dist=site/"onnxruntime-1.28.0.dist-info"
    rows=verified(dist/"RECORD", RECORD).decode()
    for row in csv.reader(io.StringIO(rows)):
        name,digest=row[:2]
        if name.startswith("onnxruntime/") and name.endswith((".pyd",".py",".dll")):
            if record_hash((site/name).read_bytes())!=digest:
                raise Missing("runtime_drift")
    import importlib.util
    # Isolated import, without exposing unrelated global packages.
    spec=importlib.util.spec_from_file_location("onnxruntime",site/"onnxruntime/__init__.py")
    ort=sys.modules.get("onnxruntime")
    if ort is None:
        ort=importlib.util.module_from_spec(spec)
        sys.modules["onnxruntime"]=ort
        try:
            spec.loader.exec_module(ort)
        except Exception:
            del sys.modules["onnxruntime"]
            raise
    if Path(ort.__file__).resolve()!=Path(spec.origin).resolve() or ort.__version__!="1.28.0":
        raise Missing("unapproved_runtime")
    return ort


def load(root=HERE):
    alphabet=verified(root/"licenses/ppocr_keys_v1.txt",KEYS).decode().splitlines()
    ort=load_ort()
    opt=ort.SessionOptions()
    opt.intra_op_num_threads=opt.inter_op_num_threads=1
    opt.execution_mode=ort.ExecutionMode.ORT_SEQUENTIAL
    opt.enable_cpu_mem_arena=opt.enable_mem_pattern=False
    opt.add_session_config_entry("session.intra_op.allow_spinning","0")
    opt.add_session_config_entry("session.inter_op.allow_spinning","0")
    nets={}
    for key,pin in PINS.items():
        data=verified(root/"models"/(key+".onnx"),pin)
        net=ort.InferenceSession(data,sess_options=opt,providers=["CPUExecutionProvider"])
        if net.get_providers()!=["CPUExecutionProvider"]:
            raise Missing("cpu_required")
        nets[key]=net
    embedded=nets["rec"].get_modelmeta().custom_metadata_map.get("character")
    if embedded is None or embedded.splitlines()!=alphabet:
        raise Missing("alphabet_mismatch")
    return nets,[""]+alphabet+[" "],embedded is not None


