"""Optional private StageCache for pre-fingerprinted, complete display streams."""
import hashlib
from pathlib import Path
import re

import cv2
import numpy as np

from engine.common.cache import StageCache
from engine.common.serialization import digest, file_digest, read_json, write_json
from engine.common.errors import check_cancel
from . import SCHEMA, ALGORITHM
from .contract import require, Inputs
from .pipeline import observe, implementation


def fingerprint_piece(number,image):
    return f"{number}:{image.shape}:{image.dtype}:".encode()+image.tobytes()


def cached_observe(result, rows, open_pixels, pixel_digest, transitions=None, *, cancel=None):
    """open_pixels must open the immutable frame set that owns pixel_digest.

    Fingerprint format: SHA256 over fingerprint_piece in display order. On a
    hit the caller's immutable content identity is trusted, no pixels are read.
    """
    check_cancel(cancel,"camera03")
    Inputs(result,transitions)
    require(re.fullmatch("[0-9a-f]{64}",pixel_digest), "Expected a pixel fingerprint")
    refs = list(rows)
    here = Path(__file__).resolve().parent
    scratch = here.parent / ".tmp"
    require(scratch.resolve()==scratch and (scratch/"cache").resolve()==scratch/"cache",
            "Indirect cache path")
    cache = StageCache(scratch/"cache",cancel=cancel)
    key = dict(schema=SCHEMA,algorithm=ALGORITHM,source_versions=result["versions"],
               result=digest(result),clock=digest(refs),pixel_digest=pixel_digest,
               transitions=digest(transitions),code=implementation(),cv=cv2.__version__,numpy=np.__version__,
               attribution=file_digest(here.parent/"licenses/manifest.json",cancel))

    def checked():
        actual = hashlib.sha256()
        for n,image in open_pixels():
            actual.update(fingerprint_piece(n,image))
            yield n,image
        require(actual.hexdigest()==pixel_digest,"Changed pixel stream")

    def build(folder):
        out = observe(result,refs,checked(),transitions,cancel=cancel)
        write_json(folder/"camera_track.json",out)

    path = cache.ensure("camera03",key,("camera_track.json",),scratch,build)
    check_cancel(cancel,"camera03")
    return read_json(path/"camera_track.json"),cache.events["camera03"]
