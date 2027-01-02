"""Package import guard and optional origin receipt for the R4.1 executable.

This is a CPython import/file check. It does not sandbox native system calls.
The only permitted external code origins are the isolated interpreter and its
installed dependencies. Engine and peer packages always come from this tree.
"""
import atexit
import hashlib
from importlib.machinery import PathFinder
import json
import os
from pathlib import Path
import sys
import time


def install(base):
    root = Path(base).resolve(strict=True)
    if getattr(sys, "_wsyh_runtime_root", None) == root:
        return
    if not (sys.flags.isolated and sys.dont_write_bytecode):
        raise RuntimeError("REQUIRE_ISOLATED_PYTHON_WITHOUT_BYTECODE_WRITES")
    runtime = root / "runtime"
    roster = json.loads((runtime/"SOURCES.json").read_text("utf8"))
    entries = roster["entries"]
    protected = {"engine", "guard", "vision", "products", "soundcheck", "isolation"}
    for name in entries:
        parts = Path(name).parts
        if parts[0] == "peers" and len(parts) >= 4 and name.endswith(".py"):
            protected.add(parts[3] if parts[2] in ("r41","r42") and len(parts)>4 else parts[2])
    exempt = tuple(dict.fromkeys(Path(p).resolve() for p in
                  (sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix)))
    start = time.time_ns()
    entry = Path(sys.argv[0]).name
    loaded,external,blocked,checked = {},set(),[],set()
    audit = os.environ.get('R42_IMPORT_AUDIT') or os.environ.get('R41_IMPORT_AUDIT') or 'audit'
    if audit:
        folder = Path(audit)
        if not folder.is_absolute():
            folder = root/folder
        folder = folder.resolve()
        if not folder.is_relative_to(root) or folder.is_relative_to(runtime):
            raise ValueError("ORIGIN_LOG_MUST_BE_INSIDE_PACKAGE")
        folder.mkdir(exist_ok=True, parents=True)
        target = folder / f"{start}-{os.getpid()}.json"
    else:
        target = None

    def stop(reason, name):
        blocked.append({"reason":reason,"module":name})
        raise ImportError(f"{reason} {name}")

    def category(path):
        if path.is_relative_to(root):
            return "package"
        if any(path.is_relative_to(p) for p in exempt):
            return "interpreter"
        return "other"

    def verify(module, file):
        if not file or file in ("built-in","frozen") or str(file).startswith("<"):
            return
        path = Path(file).resolve()
        kind = category(path)
        if kind=="other" or (module.split(".")[0] in protected and kind!="package"):
            stop("EXTERNAL_MODULE", module)
        if kind=="package":
            rel = path.relative_to(root).as_posix()
            if path.is_relative_to(runtime):
                key = path.relative_to(runtime).as_posix()
                if key not in entries:
                    stop("UNLISTED_RUNTIME_MODULE", module)
                if key not in checked:
                    if hashlib.sha256(path.read_bytes()).hexdigest()!=entries[key]["sha256"]:
                        stop("RUNTIME_MODULE_DIGEST_MISMATCH",module)
                    checked.add(key)
            loaded[module]=rel
        elif target:
            external.add(module.split(".")[0])

    def inventory():
        for name, mod in tuple(sys.modules.items()):
            if mod is None:
                continue
            file = vars(mod).get("__file__") if hasattr(mod,"__dict__") else None
            if file:
                verify(name,file)

    def write_receipt():
        if not target:
            return
        try:
            inventory()
        finally:
            report = dict(schema_version="wsyh.imports.r41",pid=os.getpid(),entry=entry,
                isolated=sys.flags.isolated,bytecode_writes=not sys.dont_write_bytecode,
                started_ns=start,finished_ns=time.time_ns(),package=loaded,
                runtime_hashes_verified=sorted(checked), interpreter=sorted(external),blocked=blocked,
                scope="CPython open/import events and loaded-module inventory")
            with target.open("x",encoding="utf8") as handle:
                json.dump(report,handle,sort_keys=True,ensure_ascii=False,indent=1)

    class LocalOnly:
        @staticmethod
        def find_spec(fullname,path=None,target=None):
            # Delegate to the regular finder. Do not change package lookup order.
            if fullname.split(".")[0] not in protected:
                return None
            spec=PathFinder.find_spec(fullname,path,target)
            if spec is not None:
                verify(fullname,spec.origin)
                for part in spec.submodule_search_locations or ():
                    if category(Path(part).resolve())!="package":
                        stop("EXTERNAL_PACKAGE_PATH",fullname)
            return spec

    def check_event(event, args):
        if event=="open":
            val=args[0]
            if not isinstance(val,(str,bytes)) or val in ("",os.devnull):
                return
            text=os.fsdecode(val)
            if text.lower().endswith((".py",".pyc",".pyo",".pyw",".pyd",".so",".zip",".pth")):
                path=Path(text).resolve()
                if category(path)=="other":
                    stop("EXTERNAL_CODE_FILE",path.name)
        elif event=="import" and len(args)>1 and args[1]:
            verify(args[0],args[1])
        elif event=="exec" and args:
            filename=getattr(args[0],"co_filename",None)
            if filename and filename.lower().endswith(".py"):
                f=Path(filename).resolve()
                if f.is_relative_to(runtime):
                    # Module specs may be executed directly, then removed from
                    # sys.modules before the exit inventory (F's run.PIN).
                    verify("@"+f.relative_to(root).as_posix(), f)

    # Install before the engine, OpenCV and the peer loader are imported.
    atexit.register(write_receipt)
    for path in sys.path:
        if not path or category(Path(path).resolve())=="other":
            stop("EXTERNAL_SEARCH_PATH", Path(path).name)
    inventory()
    sys.addaudithook(check_event)
    sys.meta_path.insert(0,LocalOnly())
    sys._wsyh_runtime_root=root
