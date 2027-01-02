"""R4 direct F consumer. Requires an isolated interpreter and local authorized arrays."""
from contextlib import contextmanager
from copy import deepcopy
from fractions import Fraction
from hashlib import sha256
import importlib.util
from pathlib import Path
import sys
import json
import guard
from engine.common.errors import EngineError
from engine.common.serialization import digest
from .. import ROOT, check, png, sources, layout, save, data_for, ContractError, MISSING

F = guard.BR / "f09"


def roster(todo):
    manifest = F/"exchange_v4/manifest.json"
    md = guard.load(manifest)
    check(md["schema_version"]=="wsyh.exchange.v4" and md["status"]=="ready"
          and md["branch"]=="F", "F_NOT_READY")
    fs = {}
    for name,expected in md["sources"].items():
        p=F/name
        check(p.resolve()==p and p.is_relative_to(F) and p.is_file(),"F_PATH")
        fs[name]=guard.sha(p)
        check(fs[name]==expected,"F_SOURCE_CHANGED")
    pub=F/'r41/exchange_v41/manifest.json'
    extra=None
    if pub.is_file():
        mark=guard.sha(pub)
        md=guard.load(pub)
        if md['status']=='ready' and md['schema_version']=='wsyh.exchange.v41' and md['branch'] in ('F','f09'):
            check({'product41.py','motion41.py'}<=md['sources'].keys(),'F41_INCOMPLETE')
            for base,key in ((F/'r41','sources'),(F,'base_sources')):
                for k,h in md[key].items():
                    f=base/k
                    check(f.resolve()==f and f.is_relative_to(base) and guard.sha(f)==h,'F41_DRIFT')
            check(guard.sha(pub)==mark,'F41_CHANGED')
            extra={'manifest_sha256':mark,'sources':md['sources']}
    return dict(manifest=guard.sha(manifest),files=fs,local=sources(todo),extension=extra)


def module(key,path):
    if key in sys.modules:
        check(Path(sys.modules[key].__file__).resolve()==path, "MODULE_COLLISION")
        return sys.modules[key]
    spec=importlib.util.spec_from_file_location(key,path)
    mod=importlib.util.module_from_spec(spec)
    sys.modules[key]=mod
    spec.loader.exec_module(mod)
    return mod


@contextmanager
def f_imports(extension,todo):
    # F imports "from run import PIN" inside composite.binding.
    # Load its known file directly. Never run setup() or its CLI.
    old=sys.modules.pop("run",None)
    try:
        run=module("run", F/"run.py")
        check(run.PIN==guard.FROZEN,"F_PIN")
        module("_f4", F/"r4/__init__.py")
        if extension:
            check('r4' not in sys.modules,'F41_COLLISION')
            sys.modules['r4']=sys.modules['_f4']
            if '09' in todo:module('_f41_product',F/'r41/product41.py')
            if '11' in todo:module('_f41_motion',F/'r41/motion41.py')
        yield
    finally:
        sys.modules.pop('r4',None)
        sys.modules.pop("run",None)
        if old is not None:
            sys.modules["run"]=old


def inspect(spec):
    if '_f41_product' in sys.modules:from _f41_product import inspect_product
    else:from _f4.product import inspect_product
    from f09_product.appearance import pixel_id
    ref,frame=png(spec["reference"]),png(spec["observation"])
    reference=spec["reference"]["sha256"]
    doc=inspect_product(frame,{reference:ref},roi_xywh=spec.get("roi_xywh"))
    doc.update(source_id=spec["observation"]["sha256"],reference_id=reference,
               reference_pixels=pixel_id(ref),observation_pixels=pixel_id(frame),
               human_visibility=None,final_identity=None,included_in_score=False)
    conflict=doc["identity"] in ("wrong_color","wrong_variant")
    status="review" if conflict else "unknown" if doc["identity"]=="unknown" else "measured"
    code="IDENTITY_CONFLICT" if conflict else "INSUFFICIENT_EVIDENCE" if status=="unknown" else None
    return doc,dict(status=status,code=code,version=doc["method"],source_id=doc["source_id"],
                    reference_id=reference,state=doc["state"],identity=doc["identity"],
                    visible_fraction=doc["visible_fraction"])


def read(spec, pages):
    from _f4.ocr import recognize_pages
    from f09_product.appearance import pixel_id
    def stream():
        for p,row in zip(pages["pages"],spec["pages"],strict=True):
            check(p["page_id"]==row["page_id"] and p["source_id"]==row["sha256"], "WRONG_PAGE")
            yield dict(name=p["page_id"],im=png(row))
    ocr=recognize_pages(stream())
    for row,page in zip(ocr["pages"],spec["pages"]):
        check(row["page_id"]==page["page_id"] and row["source_id"]==pixel_id(png(page)), "OCR_SOURCE")
    reads=[r for p in ocr["pages"] for r in p["regions"]]
    return dict(layout=pages,ocr=ocr),dict(status="partial",code=ocr.get("reason","RESTRICTED_GLYPHS"),
            version=ocr.get("algorithm_version"),page_count=len(pages["pages"]),
            sources=[p["source_id"] for p in pages["pages"]], regions=len(reads),
            recognized=sum(x["status"]=="recognized" for x in reads),ocr=ocr["status"])


def observe(spec):
    """The declared, synthetic R4 geometry generator has a known VFR prefix."""
    from engine.common.timebase import MediaClock
    from engine.media import FrameStamp
    from engine.detection import detect
    from engine.common.versions import implementation_id,__version__,ALGORITHM_VERSION,SCHEMA_VERSION
    from f09_product.bundle import read_line
    from _f4.composite import bind_inputs
    from transitions import analyze
    src=read_line(data_for(spec["motion"],4<<20).decode("utf8"))
    check(src["evidence_status"]=="synthetic_numeric" and src["source_version"]=="r4-geometric-1"
          and src["algorithm_version"]=="declared-positions-1" and src["stream_index"]==0
          and src["source_versions"]=={"generator":"r4-1"} and src["time_base"]=="1/90000","NUMERIC_PILOT_ONLY")
    a,b=src["start_frame"],src["end_frame_exclusive"]
    w,h=src["display_size"]
    check(0<=a<b<=4096 and b-a==len(spec["observations"])==len(src["frames"])<=192
          and w*h*(b-a)<=24_000_000,"WINDOW_LIMIT")
    origin={k:src[k] for k in ("source_id","stream_index","start_frame","end_frame_exclusive",
            "time_base","selection","display_size","index_digest","pixel_digest","source_version","algorithm_version")}
    check(src["result_digest"]==digest(origin) and src["source_id"]==digest([src["index_digest"],src["pixel_digest"]])
          and spec["binding_digest"]==src["binding_digest"]==digest([origin,src["frames"]]),"MOTION_BINDING")
    stamps=[]
    tick=2**53+123
    for i in range(b):
        duration=(1800,2700,3600,4500)[i%4]
        stamps.append(FrameStamp(tick,tick,duration,i==0))
        tick+=duration
    clock=MediaClock(stamps,{"time_base":src["time_base"],"container_start_us":0})
    sel=clock.select(start_frame=a,end_frame=b)
    refs=[clock.ref(n,sel) for n in range(a,b)]
    check(digest(refs)==src["index_digest"] and sel.to_dict()==src["selection"],"CLOCK_BINDING")
    pairs=[]
    for ref,obs in zip(refs,spec["observations"],strict=True):
        check(all(obs[k]==ref[k] and type(obs[k]) is type(ref[k]) for k in ("pts","time_base","source_frame")),
              "FRAME_IDENTITY")
        pairs.append((ref["source_frame"],png(obs)))
    result=detect(((n,Fraction(clock.tick(n),90),im) for n,im in pairs),source_end=True)
    cuts=[x["frame"] for x in result["boundaries"]]
    limits=[a,*cuts,b]
    versions=dict(engine=__version__,algorithm=ALGORITHM_VERSION,implementation=implementation_id(),schema=SCHEMA_VERSION)
    result.update(sha256=src["source_id"],synthetic=True,input_kind="synthetic_numeric",versions=versions,
                  status="ok",frame_exact=True,timeline=clock.summary(),selection=sel.to_dict(),cuts=cuts,
                  media=dict(source_id=src["source_id"],width=w,height=h,time_base=src["time_base"],stream_index=0),
                  hard_cuts=[x["frame"] for x in result["boundaries"] if x["type"]=="hard"],
                  shots=[dict(shot_id=f"s{j}",start_frame=l,end_frame=u) for j,(l,u)
                         in enumerate(zip(limits,limits[1:]),1)],frame_index="frame_index.jsonl")
    receipt=bind_inputs(result,refs,pairs)
    check(receipt["pixel_digest"]==src["pixel_digest"],"SOURCE_PIXELS_CHANGED")
    trans=analyze(result,refs,iter(pairs),binding=receipt)
    motion=deepcopy(src)
    motion.update(receipt)
    motion.update(source_versions=versions,binding_digest=digest([receipt,src["frames"]]))
    return result,refs,pairs,receipt,trans,motion


def compose(spec,page_specs,pages,out,fit):
    import cv2
    import numpy as np
    from f11_motion.program import layer_id
    new='_f41_motion' in sys.modules
    if new:from _f41_motion import compile_scene,Player
    else:from _f4.composite import compile_scene, render_at, Player
    result,refs,pairs,receipt,trans,motion=observe(spec)
    for key,obj in (("01",result),("02",trans),("motion",motion),("binding",receipt)):
        save(out/(key+".json"),obj)
    with (out/"frame_index.jsonl").open("x",encoding="utf8") as fp:
        for row in refs:
            fp.write(json.dumps(row)+"\n")
    entries,assets=[],{}
    owners=set()
    bg=png(spec["background"])
    lookup={p["page_id"]:(p,q) for p,q in zip(pages["pages"],page_specs,strict=True)}
    layers=spec["layers_back_to_front"]
    check(1<=len(layers)<=8,"LAYER_COUNT")
    for j,s in enumerate(layers):
        token=(s["page_id"],s["layer_id"])
        check(token not in owners,"DUPLICATE_LAYER")
        owners.add(token)
        page,p=lookup[s["page_id"]]
        asset=layer_id(page,s["layer_id"],s["track_id"])
        check(all(s[k]==asset[k] for k in ("source_id","crop_sha256","box_xyxy")),"WRONG_PAGE_OR_LAYER")
        slot=s["track_id"]
        check(slot not in assets,"DUPLICATE_TRACK")
        assets[slot]=(page,png(p))
        bundle=fit(motion,slot,"screen")
        entries.append(dict(slot=slot,asset=asset,z=j,bundle=bundle,opacity=s.get("opacity"),
                            rotation_deg=s.get("rotation_deg")))
        save(out/f"bundle-{j}.json",bundle)
    doc=compile_scene(result,refs,receipt,motion,trans,entries,background=bg,**(dict(pixels=pairs,assets=assets) if new else {}))
    scene_sha=save(out/"scene.json",doc)
    scene=guard.load(out/"scene.json")
    player=Player(scene,assets,bg,**(dict(expected_receipt=receipt) if new else {}))
    frames=[]
    for j,((i,frame),ref) in enumerate(zip(pairs,refs,strict=True)):
        r=(render_at(scene,assets,source_frame=i,pts=ref["pts"],background=bg)
           if not j and not new else player.at(i,ref["pts"]))
        item=dict(source_frame=i,pts=ref["pts"],status=r["status"],missing=r["missing"])
        if r["bgra"] is not None:
            im=r["bgra"][:,:,:3]
            diff=cv2.absdiff(im,frame)
            name=f"replay-{i}.png"
            ok,payload=cv2.imencode(".png",im)
            check(ok,"PNG_MISSING")
            with (out/name).open("xb") as fp:
                fp.write(payload)
            item.update(file=name,sha256=sha256(payload).hexdigest(),
                        different_pixels=int(np.any(diff,axis=2).sum()),max_error=int(diff.max()))
        frames.append(item)
    valid=[r for r in frames if "different_pixels" in r]
    exact=sum(r["different_pixels"]==0 for r in valid)
    status=("unknown" if not valid else "partial" if len(valid)<len(frames)
           else "mismatch" if exact<len(valid) else "measured")
    code={"unknown":"UNMEASURED_LAYER","partial":"INCOMPLETE","mismatch":"PIXEL_DIFFERENCE","measured":None}[status]
    summary=dict(status=status,code=code,version=scene["algorithm_version"],source_id=scene["source_id"],
                 time_base=scene["time_base"],selection=scene["selection"],layers=len(entries),
                 compared=len(valid),exact=exact,different_pixels=sum(x["different_pixels"] for x in valid) if valid else None)
    return dict(**summary,frames=frames,scene_sha256=scene_sha,input_kind="synthetic_numeric",
                original_motion=spec["motion"]["sha256"],transition_digest=digest(trans)),summary


def supplement(config,out):
    out=Path(out).absolute()
    check(out.resolve()==out and out.is_relative_to(ROOT) and out!=ROOT, "OUTPUT_PATH")
    out.mkdir(parents=True,exist_ok=True)
    check(not any(out.iterdir()),"OUTPUT_NOT_EMPTY")
    todo={k for k in MISSING if config.get(k) is not None}
    answers={k:dict(status="not_applicable",code=v,file=None) for k,v in MISSING.items()}
    if not todo:
        return answers
    before=roster(todo)
    save(out/"sources-before.json",before)
    with f_imports(before['extension'],todo):
        pages=None
        for k in sorted(todo):
            try:
                if k=="09":
                    data,summary=inspect(config[k])
                elif k=="10":
                    pages=layout(config[k])
                    data,summary=read(config[k],pages)
                else:
                    if pages is None:
                        answers[k].update(status="unknown",code="LAYOUT_INPUT_REQUIRED")
                        continue
                    from _f4.deps import begin,end
                    public,_,prior=begin()
                    save(out/"peers.json",prior)
                    try:
                        data,summary=compose(config[k],config["10"]["pages"],pages,out,public[-1])
                    finally:
                        end(prior)
            except (EngineError,ContractError,ValueError,KeyError,TypeError,IndexError,OSError) as exc:
                summary=dict(status="error",code=getattr(exc,"code",None) or str(exc)[:60],error=type(exc).__name__)
                data=summary.copy()
            name=k+".json"
            summary.update(file=name,sha256=save(out/name,data),api="exchange_v41" if before["extension"] and k in ("09","11") else "exchange_v4")
            answers[k]=summary
    after=roster(todo)
    save(out/"sources-after.json",after)
    check(before==after,"UPSTREAM_CHANGED")
    return answers
