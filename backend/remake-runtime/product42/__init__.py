"""R4.2 adapters for explicitly requested F inputs. Run in a fresh supervised child.

External OCR assets are a caller-controlled capability. No page field can select
a model directory. The standalone still and composite diagnostics never add to
a video score. Use bound_product() only with pre-existing independently trusted
adoption documents, actual pixels and a verified E source.
"""
from collections import Counter
from contextlib import contextmanager
import hashlib
import json
import math
from pathlib import Path, PurePosixPath
import sys

_CODE = {
    "09": ("sku42.py",),
    "10": ("text42/__init__.py", "text42/edit.py", "text42/_font.py",
           "text42/_models.py", "text42/_ocr.py", "text42/_slot.py", "text42/assets.json"),
    "11": ("replay42.py",),
}
_POLICY = "2e720e20d04cd8eb87a4c537b85c7cac7156debc4d1a2534f125eb42a7db0b77"
_RC2_PRODUCTS = "28450667ffddef5de8af7ce7ad4bb2bfba3677197a0552a4507db22491b8eee5"


def _check(ok, why):
    if not ok:
        raise ValueError(why)


def _sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _member(root, key):
    p = PurePosixPath(key)
    _check(key == p.as_posix() and not p.is_absolute() and
           not any(c in key for c in ("\\", ":")) and ".." not in p.parts, "UNSAFE_F_MEMBER")
    target = root / p
    _check(target.resolve() == target and target.is_relative_to(root), "REDIRECTED_F_MEMBER")
    return target


def runtime(root=None, *, allow_partial=False):
    """Static read-back. No imports of numerical, imaging or OCR libraries."""
    if root is None:
        import guard
        root = guard.BR / "f09" / "r42"
    root = Path(root).absolute()
    report = dict(available=False, authority="wsyh.exchange.v42", selected="exchange_v41",
                  allow_partial=bool(allow_partial), state="missing", reason="F42_NOT_INSTALLED")
    f = _member(root, "exchange_v42/manifest.json")
    if not f.is_file():
        return report
    sig = _sha(f)
    m = json.loads(f.read_bytes())
    _check(m["schema_version"] == report["authority"] and m["branch"] in ("F", "f09") and
           sorted(m["modules"]) == sorted(_CODE) and set(_CODE) <= m["api"].keys(),
           "F42_WRONG_CONTRACT")
    report.update(manifest=sig, state=m["status"], version=m.get("version"))
    if m["status"] != "ready" and not (allow_partial and m["status"] == "partial"):
        return dict(report, reason="F42_NOT_READY")
    declared = dict(m["sources"])
    artifact = m.get("artifact_sha256", {}).get("text42/assets.json") or m.get('runtime_sha256',{}).get('text42/assets.json')
    if artifact:
        _check(declared.get("text42/assets.json", artifact) == artifact, "F42_CONFLICTING_POLICY")
        declared["text42/assets.json"] = artifact
    _check(declared.get("text42/assets.json") == _POLICY, "F42_ASSET_POLICY_CHANGED")
    required = {s for group in _CODE.values() for s in group}
    _check(required <= declared.keys(), "F42_INCOMPLETE_CLOSURE")
    if m.get("runtime_sha256"):
        _check(all(m["runtime_sha256"].get(k)==declared[k] for k in required),"F42_RUNTIME_DRIFT")
    mismatches, checked = [], {}
    for group, base, members in (("sources", root, declared),
                                 ("base_sources", root.parent, m["base_sources"])):
        seen = set()
        checked[group] = {}
        for key, expected in members.items():
            _check(key.casefold() not in seen, "F42_DUPLICATE_PATH")
            seen.add(key.casefold())
            p = _member(base, key)
            actual = _sha(p) if p.is_file() else None
            checked[group][key] = actual
            if actual != expected:
                mismatches.append([group, key])
    _check(_sha(f) == sig, "F42_PUBLISHER_MOVED")
    report.update(checked=checked, differences=mismatches)
    if mismatches:
        return dict(report, reason="F42_SOURCE_DRIFT")
    return dict(report, available=True, reason=None,
                selected="exchange_v42" if m["status"]=="ready" else "exchange_v42_partial_trial")


def _peer41(branch,letter,key,pkg):
    import guard
    from products.v4 import module
    base = guard.BR / branch / "r41"
    manifest = _member(base,"exchange_v41/manifest.json")
    mark=_sha(manifest)
    md = guard.load(manifest)
    _check(md["schema_version"]=="wsyh.exchange.v41" and md["status"]=="ready" and
           md["branch"] in (letter,branch) and key in md["modules"],"UNSIGNED_"+letter+"41")
    files = {p.relative_to(base).as_posix():_sha(p) for p in
             sorted((base/pkg).rglob("*.py"))}
    _check(pkg+"/__init__.py" in files and all(
        md["sources"].get(k)==v and _member(base,k).is_file() for k,v in files.items()) and _sha(manifest)==mark,letter+"41_DRIFT")
    return module(pkg,base/pkg/"__init__.py"), dict(manifest=mark,files=files)


def _a41():
    return _peer41("a02","A","02","transitions41")


def _c41():
    return _peer41("c04","C","05","easing05")


@contextmanager
def _imports(todo, prior):
    import guard
    import products.v4 as v4
    base = guard.BR / "f09"
    host = base / "r42"
    _check(prior.get("extension"), "F41_REQUIRED")
    aliases = ("product41", "handoff09", "motion41", "sku42", "replay42", "text42")
    _check(not any(key in sys.modules for key in aliases), "F42_REQUIRES_FRESH_CHILD")
    # The legacy roster looks up c04/easing05. The F42 composer requires the
    # separately signed c04/r41/easing05. Restore the original import context.
    local_names=('easing05','transitions41')
    saved={k:v for k,v in sys.modules.items() if k.split('.')[0] in local_names}
    for k in saved:sys.modules.pop(k,None)
    with v4.f_imports(prior["extension"], todo):
        try:
            modules={}
            if "09" in todo:
                sys.modules["product41"] = sys.modules["_f41_product"]
                v4.module("handoff09",base/"r41/handoff09.py")
                modules["09"] = v4.module("sku42",host/"sku42.py")
            if "10" in todo:
                import products
                _check(_sha(Path(products.__file__))==_RC2_PRODUCTS, "UNREVIEWED_RC2")
                modules["10"] = v4.module("text42",host/"text42/__init__.py")
                _check(modules["10"].ASSET_ID==_POLICY,"TEXT_POLICY_CHANGED")
            if "11" in todo:
                sys.modules["motion41"] = sys.modules["_f41_motion"]
                _c41()
                modules["11"] = v4.module("replay42",host/"replay42.py")
            yield modules
        finally:
            for name in tuple(sys.modules):
                if name in aliases or name.startswith("text42.") or name.split('.')[0] in local_names:
                    sys.modules.pop(name,None)
            sys.modules.update(saved)


def _still(api, spec, admission=None):
    from products import png
    from f09_product.appearance import pixel_id
    ref = png(spec["reference"])
    image = png(spec["observation"])
    rid = spec["reference"]["sha256"]
    rivals = {r["sha256"]:png(r) for r in spec.get("alternatives",())}
    from checks43 import inspect_supplements
    additional=spec.get("additional") or {}
    _check(set(additional)<=set(("sku","alternate","empty")),"UNKNOWN_REFERENCE_ROLE")
    material={k:{key:png(row)for key,row in refs.items()}for k,refs in additional.items()}
    _check(not (set(rivals)&set(material.get("alternate",{}))),"REFERENCE_CONFLICT")
    material.setdefault("alternate",{}).update(rivals)
    trust=admission or {}
    checked=inspect_supplements(api,image,{rid:ref},{},material,
        registry=trust.get("registry",{}),expected=trust.get("current_scopes",{}),
        acquired=spec.get("asset_scopes",{}),roi=spec.get("roi_xywh"),required=trust.get("required",()))
    if not checked["finding"]:
        return checked,dict(status="unknown",code="NO_VERIFIED_SKU",version=api.VERSION,
                    source_id=spec["observation"]["sha256"],reference_id=rid,identity="unknown")
    finding=dict(checked["finding"],screen43=checked["evidence"])

    label=finding["identity"]
    conflict=label in ("wrong_color","wrong_variant")
    state="review" if conflict else "unknown" if label=="unknown" else "measured"
    if checked["evidence"]["has_rejections"] and state=="measured":state="review"
    code="IDENTITY_CONFLICT" if conflict else "INSUFFICIENT_EVIDENCE" if state=="unknown" else None
    finding.update(source_id=spec["observation"]["sha256"],reference_id=rid,
                   reference_pixels=pixel_id(ref),observation_pixels=pixel_id(image),
                   human_visibility=None,final_identity=None,included_in_score=False,scope="independent_still")
    return finding,dict(status=state,code=code,version=api.VERSION,source_id=finding["source_id"],
        reference_id=rid,state=finding["state"],identity=label,visible_fraction=finding["visible_fraction"])


def bound_product(source, refs, pixels, receipt, snapshot, views, source_frame, *,
                  review, expected_snapshot, expected_review, allow_partial=False, **options):
    """Read-only host hand-off. The caller supplies both independent expected documents.

    This route does not create a SKU, resource, adoption or order. A result remains
    a single-frame check regardless of the enclosing selection length.
    """
    import products.v4 as v4
    from engine.common.serialization import digest
    before=runtime(allow_partial=allow_partial)
    _check(before["available"],before["reason"])
    _check(digest(snapshot)==digest(expected_snapshot) and digest(review)==digest(expected_review),
           "DETACHED_AUTHORIZATION")
    prior=v4.roster({"09"})
    _,reader=_peer41("e08","E","08","e08_v4")
    with _imports({"09"},prior) as modules:
        api=modules["09"]
        from checks43 import background
        scope=api.commerce_scope(expected_snapshot,expected_review)
        primary,selected=[item["resource_id"] for item in scope["submitted_photos"][:2]]
        required={k:v for k,v in views.items() if k in (primary,selected)}
        _,roles,_=api.adapt(expected_snapshot)
        roles={r["resource_id"]:r["role"] for r in roles}
        extra={k:v for k,v in views.items() if k not in required}
        _check(all(roles.get(k) in ("sku","alternate") for k in extra),"UNREGISTERED_ADDITIONAL_ROLE")
        candidates={kind:{k:v for k,v in extra.items()if roles[k]==kind}for kind in ("sku","alternate")}
        candidates["empty"]=options.pop("empty_views",None) or {}
        supplied=options.pop("asset_scopes",{})
        inventory={api.resource(x):x.get("pixelSha256") for x in expected_snapshot["references"]}
        registry={kind:{k:v for k,v in inventory.items()if roles.get(k)==kind}for kind in ("sku","alternate")}
        registry["empty"]=scope["independent_empty_views"]
        expected={kind:digest({"role":kind,"scope":scope,"source":source.raw["sha256"],
                 "stream":source.raw["media"]["stream_index"],"selection":source.raw["selection"],"frame":source_frame,
                 "camera":digest(source.packets["02"])})for kind in ("sku","alternate","empty")}
        plate=options.pop("empty_background",None)
        if plate is not None:
            from f09_product.appearance import pixel_id
            ident=next((k for k,v in registry["empty"].items()if v==pixel_id(plate)),None)
            _check(ident and ident not in candidates["empty"],"UNBOUND_PLATE")
            candidates["empty"]=dict(candidates["empty"],**{ident:plate})
        filtered,screen=background(candidates,registry=registry,expected=expected,acquired=supplied,known=required)
        views={**required,**filtered["sku"],**filtered["alternate"]}
        options["empty_views"]=filtered["empty"] or None
        packet,proof=api.frame_packet(source.raw,refs,pixels,receipt,snapshot,views,source_frame,
            transitions=source.packets["02"],review=review,**options)
        gate=api.consume(source,packet,proof,expected_snapshot,expected_review)
    _check(before==runtime(allow_partial=allow_partial) and prior==v4.roster({"09"}),"F42_CHANGED")
    _check(reader==_peer41("e08","E","08","e08_v4")[1],"E41_CHANGED")
    return dict(packet=packet,proof=proof,gate=gate,screen43=screen,scope="sample_only",identity_approved=False,
                included_in_score=False,producer_manifest=before["manifest"])


def _pages(api,spec,assets,cancel,timeout):
    from engine.common.serialization import digest
    report=api.from_rc2(spec,assets=assets,cancel=cancel,timeout=timeout)
    api.validate(report,expected_digest=report["digest"])
    ocr=report["ocr"]
    raw=report["raw_layout"]
    records=[r for p in ocr["pages"] for r in p["regions"]]
    if ocr["status"]=="unavailable":
        _check(not report["bindings"] and digest(raw)==digest(report["layout"]),"UNAVAILABLE_TEXT_BOUND")
    return report,dict(status="partial" if ocr["status"]=="unavailable" or not report["bindings"] else "review",
        code=ocr.get("reason") or ("TEXT_REVIEW" if report["bindings"] else "NO_CONFIRMED_TEXT"),
        version=report["version"],ocr=ocr["status"],page_count=len(raw["pages"]),
        sources=[p["source_id"] for p in raw["pages"]],regions=len(records),
        recognized=len(report["bindings"]),approved=False,asset_status=report["inventory"]["status"],
        layout_digest=digest(raw))


def _compose(api,spec,page_specs,layout,out,cancel):
    """Compile actual supplied layers and compare the resulting BGRA against separate observations."""
    import numpy as np
    import cv2
    import guard
    from engine.common.errors import check_cancel
    from engine.common.serialization import digest
    from products import png,save
    from products.v4 import observe
    from f11_motion.program import layer_id
    from easing05.multichannel import fit_channels as fit

    # The RC2 helper validates authorized source bytes, the integer PTS array, and
    # a declared synthetic motion contract. Never upgrade that to tracked motion.
    one,refs,pairs,binding,_,motion=observe(spec)
    _check(one.get("synthetic") is True and motion["evidence_status"]=="synthetic_numeric",
           "NUMERIC_ONLY")
    a,roster=_a41()
    packet=a.reconcile(one,refs,iter(pairs),binding=binding,core_size=16,overlap=8,cancel=cancel)
    save(out/"A41.json",packet)
    save(out/"A41-sources.json",roster)
    _check(packet["audit"]["eligible_for_joint_motion"],"A02_NOT_BOUND")
    pages={p["page_id"]:(p,q) for p,q in zip(layout["pages"],page_specs,strict=True)}
    _check(len(pages)==len(page_specs),"PAGE_COLLISION")
    for p,q in pages.values():
        _check(p["page_id"]==q["page_id"] and p["source_id"]==q["sha256"],"PAGE_BINDING")
    bg=png(spec["background"])
    entries,assets,used=[],{},set()
    layers=spec["layers_back_to_front"]
    _check(1<=len(layers)<=8,"LAYER_COUNT")
    _,pins=_c41()
    try:
        save(out/"peers.json",pins)
        for z,item in enumerate(layers):
            check_cancel(cancel,"layer")
            page_id,layer,slot=item["page_id"],item["layer_id"],item["track_id"]
            _check((page_id,layer) not in used and slot not in assets, "DUPLICATE_LAYER")
            used.add((page_id,layer))
            page,original=pages[page_id]
            asset=layer_id(page,layer,slot)
            _check(all(item[k]==asset[k] for k in ("source_id","crop_sha256","box_xyxy")),"WRONG_PAGE")
            assets[slot]=(page,png(original))
            entries.append(dict(slot=slot,asset=asset,z=z,bundle=fit(motion,slot,"screen"),
                                opacity=item.get("opacity"),rotation_deg=item.get("rotation_deg")))
        key=api.source_key(binding,motion,packet,entries,background=bg)
        project=api.compile_scene(one,refs,binding,motion,packet,entries,pixels=pairs,assets=assets,
                                  background=bg,expected_key=key)
        revision=project["program_digest"]
        scene_sha=save(out/"scene.json",project)
        save(out/"scene-binding.json",dict(source_key=key,program_digest=revision,inputs=binding,
             source_id=one["sha256"],stream_index=one["media"]["stream_index"],time_base=one["timeline"]["time_base"],
             selection=one["selection"],motion_digest=digest(motion),packet_digest=digest(packet),
             scene_sha256=scene_sha,scope="synthetic_numeric"))
        player=api.Player(guard.load(out/"scene.json"),assets,bg,expected_key=key,expected_program_digest=revision)
        frames=[]
        for ref,(k,target) in zip(refs,pairs,strict=True):
            check_cancel(cancel,"replay")
            step=player.at(k,ref["pts"])
            _check(step["ref"]["source_frame"]==k==ref["source_frame"] and step["ref"]["pts"]==ref["pts"],
                   "REPLAY_CLOCK")
            frame=dict(source_frame=k,pts=ref["pts"],effective_pts=ref["effective_pts"],time_base=ref["time_base"],
                       status=step["status"],basis=step["picture_basis"],missing=step["missing"])
            if step["bgra"] is not None:
                img=step["bgra"][:,:,:3]
                diff=cv2.absdiff(img,target)
                matched=int(np.any(diff,axis=2).sum())
                _check((matched==0)==step["source_exact"],"PIXEL_AUDIT")
                ok,payload=cv2.imencode(".png",img)
                _check(ok,"REPLAY_PNG")
                filename=f"replay-{k}.png"
                with (out/filename).open("xb") as file:
                    file.write(payload)
                frame.update(file=filename,sha256=hashlib.sha256(payload).hexdigest(),
                             different_pixels=matched,max_error=int(diff.max()))
            else:
                _check(step["status"]=="unreconstructable","MISSING_PIXELS")
            frames.append(frame)
    finally:
        _check(_c41()[1]==pins,"C41_CHANGED")
    _check(_a41()[1]==roster,"A41_CHANGED")
    counts=Counter(f["status"] for f in frames)
    valid=[f for f in frames if "different_pixels" in f]
    exact=sum(f["different_pixels"]==0 for f in valid)
    state=("unknown" if not valid else "mismatch" if exact!=len(valid)
           else "partial" if counts["editable"]!=len(frames) else "measured")
    code={"unknown":"UNMEASURED_LAYER","partial":"INCOMPLETE_EDITABILITY",
          "mismatch":"PIXEL_DIFFERENCE","measured":None}[state]
    summary=dict(status=state,code=code,version=project["algorithm_version"],source_id=one["sha256"],
        stream_index=one["media"]["stream_index"],selection=one["selection"],time_base=one["timeline"]["time_base"],
        layers=len(entries),compared=len(valid),exact=exact,frame_states=dict(counts),
        different_pixels=sum(f["different_pixels"] for f in valid) if valid else None)
    return dict(**summary,frames=frames,input_kind="synthetic_numeric",scene_sha256=scene_sha,
                original_motion=spec["motion"]["sha256"],included_in_score=False), summary


def supplement(config,out,assets=None,*,allow_partial=False,cancel=None,timeout=15,admission=None):
    """Accept the RC2 09/10/11 config and emit per-module summaries in a new empty folder.

    Run in a dedicated process. Keep a single thread responsible for the Windows
    media mutex when OCR is requested. No caller-supplied model directory is read
    from the page spec. The outer supervisor owns timeouts and process cleanup.
    """
    import guard
    import products.v4 as v4
    from products import check,save,MISSING,ContractError
    from engine.common.errors import check_cancel,EngineError
    from engine.common.serialization import digest

    check(sys.flags.isolated and sys.dont_write_bytecode,"ISOLATION_REQUIRED")
    check(type(config) is dict and set(config)<=set(_CODE),"PRODUCT_KEYS")
    check(type(timeout) in (int,float) and math.isfinite(timeout) and 0<timeout<=60,"OCR_TIMEOUT")
    if assets is not None:
        assets=Path(assets)
        check(assets.is_absolute() and assets.resolve()==assets,"ASSET_ROOT_MUST_BE_ABSOLUTE")
    out=Path(out).absolute()
    check(out.resolve()==out and out.is_relative_to(guard.BASE) and out!=guard.BASE,"OUTPUT_PATH")
    out.mkdir(parents=True,exist_ok=True)
    check(not any(out.iterdir()),"OUTPUT_NOT_EMPTY")
    check_cancel(cancel,"products")
    todo={k for k in _CODE if config.get(k) is not None}
    answers={k:dict(status="not_applicable",code=reason,file=None) for k,reason in MISSING.items()}
    if not todo:
        return answers
    before=runtime(allow_partial=allow_partial)
    original=digest(config)
    if not before["available"]:
        fallback=v4.supplement(config,out)
        check(before==runtime(allow_partial=allow_partial) and digest(config)==original,"SOURCES_OR_INPUT_CHANGED")
        for k in todo:
            fallback[k].update(fallback=before["reason"],included_in_score=False)
        save(out/"F42-fallback.json",before)
        return fallback
    prior=v4.roster(todo)
    save(out/"sources-before.json",dict(prior,f42=before,request_sha256=original))
    pages=None
    with _imports(todo,prior) as modules:
        for key in sorted(todo):
            check_cancel(cancel,"product")
            spec=config[key]
            try:
                if key=="09":
                    data,summary=_still(modules[key],spec,admission)
                elif key=="10":
                    data,summary=_pages(modules[key],spec,assets,cancel,timeout)
                    # Exact observed page and crop provenance are stable even when
                    # optional OCR adds new layers to the editable layout.
                    pages=data["raw_layout"]
                elif pages is not None:
                    data,summary=_compose(modules[key],spec,config["10"]["pages"],pages,out,cancel)
                else:
                    summary=dict(status="unknown",code="LAYOUT_INPUT_REQUIRED")
                    data=dict(summary)
            except (ValueError,EngineError,ContractError,KeyError,IndexError,TypeError,OSError) as exc:
                if getattr(exc,"code",None) in ("CANCELLED","TIMEOUT") or isinstance(exc,InterruptedError):
                    raise
                summary=dict(status="error",code=getattr(exc,"code",None) or
                    (str(exc)[:80] if isinstance(exc,(ValueError,ContractError)) else "INVALID_PRODUCT_INPUT"),
                    exception=type(exc).__name__)
                data=dict(summary)
            name=key+".json"
            summary.update(file=name,sha256=save(out/name,data),api=before["selected"],
                           included_in_score=False)
            answers[key]=summary
    check_cancel(cancel,"products_commit")
    after=runtime(allow_partial=allow_partial)
    post=v4.roster(todo)
    check(before==after and prior==post and digest(config)==original,"SOURCES_OR_INPUT_CHANGED")
    save(out/"sources-after.json",dict(post,f42=after,request_sha256=original))
    return answers
