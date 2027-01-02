"""Host bindings for the frozen text42 reader and verified CPU runtimes."""
from contextlib import contextmanager
from hashlib import file_digest, sha256
from importlib.util import find_spec
from pathlib import Path
import sys
import threading

import cv2
import numpy as np

import guard
from engine.common.errors import check_cancel

# Digests cover executable wheel contents. pip's generated RECORD paths depend on
# the installation directory. The separately frozen asset manifest is unchanged.
PROFILES = {
    "linux": ((3, 12), "2.2.6", "4.11.0", "33e36b2e3a0ad4ed4937724271d51911f9c55520856352d959b66b4eb3948110"),
    "win32": ((3, 13, 7), "2.3.5", "4.14.0", "d9f5829b369a0a626ab349c390ced62284f3c0f0c44d5d1e937593268e8998f2"),
}


def supported():
    profile = PROFILES.get(sys.platform)
    if profile is None:
        return False
    py, numpy, opencv, _ = profile
    return (sys.version_info[:len(py)] == py and np.__version__ == numpy
            and cv2.__version__ == opencv and sys.maxsize > 2**32)


def runtime_digest(folder):
    """Hash the CPU wheel's code, including native providers, independent of pip paths."""
    root = folder.resolve(strict=True)
    if root != folder or not root.is_dir():
        raise ValueError("RUNTIME_PATH")
    result = sha256()
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        if path.is_symlink() or path.resolve() != path:
            raise ValueError("RUNTIME_REDIRECT")
        if path.is_dir():
            continue
        if path.suffix.lower() not in (".py", ".pyd", ".dll", ".so") and ".so." not in path.name:
            continue
        if not path.is_file() or path.stat().st_size > 96 << 20:
            raise ValueError("RUNTIME_FILE")
        result.update(path.relative_to(root).as_posix().encode("utf8") + b"\0")
        with path.open("rb") as stream:
            result.update(file_digest(stream, "sha256").digest())
    return result.hexdigest()


def load_cpu():
    from text42._models import Missing

    prefix = Path(sys.prefix).resolve()
    site = "Lib/site-packages" if sys.platform == "win32" else "lib/python3.12/site-packages"
    package = prefix / site / "onnxruntime"
    try:
        spec = find_spec("onnxruntime")
        if (spec is None or not spec.origin or Path(spec.origin) != package / "__init__.py"
                or runtime_digest(package) != PROFILES[sys.platform][-1]):
            raise Missing("unapproved_runtime")
        import onnxruntime as ort
    except (ImportError, OSError, ValueError, AttributeError) as error:
        raise Missing("runtime_unavailable") from error
    if (ort.__version__ != "1.28.0" or Path(ort.__file__) != package / "__init__.py"
            or "CPUExecutionProvider" not in ort.get_available_providers()):
        raise Missing("unapproved_runtime")
    return ort


def include_antialias(im, regions):
    """Bind a one-pixel glyph fringe only when the next two rings are clean."""
    h, w = im.shape[:2]
    for region in regions:
        if region["status"] != "measured" or region["orientation"] != "horizontal":
            continue
        x, y, u, v = region["box_xyxy"]
        if min(x, y, w-u, h-v) < 3:
            continue

        def overlaps(other):
            l, t, r, b = other["box_xyxy"]
            return x-1 < r and l < u+1 and y-1 < b and t < v+1

        if any(overlaps(other) for other in regions if other is not region):
            continue
        block = im[y-3:v+3, x-3:u+3]
        margin = np.vstack([a.reshape(-1, 3) for a in
                            (block[:2], block[-2:], block[2:-2, :2], block[2:-2, -2:])])
        bg = np.median(margin, axis=0)
        if np.max(np.abs(margin-bg)) > 12:
            continue
        # The original renderer still verifies the full crop, contrast, color and margin.
        core = block[2:-2, 2:-2]
        sides = ((core[0], core[1]), (core[-1], core[-2]),
                 (core[:, 0], core[:, 1]), (core[:, -1], core[:, -2]))
        pads = []
        for outer, inner in sides:
            delta = np.max(np.abs(outer-bg), axis=1)
            fringe = delta > 12
            ink = np.pad(np.max(np.abs(inner-bg), axis=1) > 12, 1)
            adjacent = ink[:-2] | ink[1:-1] | ink[2:]
            if np.any(delta > 96) or np.any(fringe & ~adjacent):
                break
            pads.append(int(fringe.any()))
        else:
            top, bottom, left, right = pads
            region["box_xyxy"] = [x-left, y-top, u+right, v+bottom]


@contextmanager
def reader(text, media):
    """Bind only within one supervised job. Preserve asset and pixel verification."""
    from text42 import _models, _ocr
    if not guard.active or threading.current_thread() is not threading.main_thread() or not supported():
        raise RuntimeError("UNSUPERVISED_OCR")

    def read(rows, assets, timeout, cancel):
        with media(timeout=timeout, cancel=cancel):
            inv = text.inventory(assets)
            if inv["status"] != "verified":
                return inv, text._unavailable(inv["reason"])
            data = _ocr.recognize_pages(rows, root=Path(assets), cancel=cancel)
            check_cancel(cancel, "host_ocr")
            for row, page in zip(rows, data["pages"]):
                include_antialias(row["im"], page["regions"])
            if text.inventory(assets) != inv:
                raise ValueError("ASSET_CHANGED_DURING_CALL")
            data["host"] = dict(platform=sys.platform, python=sys.version_info[:3],
                                numpy=np.__version__, opencv=cv2.__version__,
                                runtime=PROFILES[sys.platform][-1], adapter=guard.sha(__file__))
            return inv, data

    previous_read, previous_load = text._read, _models.load_ort
    try:
        _models.load_ort = load_cpu
        text._read = read
        yield
    finally:
        text._read, _models.load_ort = previous_read, previous_load

