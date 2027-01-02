"""FreeType adapter for the supervised Linux product preview worker."""
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import threading

import numpy as np

import guard
from engine.common.errors import EngineError

FAMILY = "Noto Sans SC"


def _load(assets):
    from text42._font import FONTS

    name, expected = FONTS[FAMILY]
    path = Path(assets) / "fonts" / name
    if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError("FONT_PATH")
    with path.open("rb") as stream:
        data = stream.read(24_000_001)
    if len(data) > 24_000_000 or sha256(data).hexdigest() != expected:
        raise ValueError("FONT_DIGEST")

    from fontTools import __version__ as fonttools_version
    from fontTools.ttLib import TTFont
    from PIL import ImageFont, __version__ as pillow_version

    if (fonttools_version, pillow_version) != ("4.60.1", "11.3.0"):
        raise ValueError("FONT_RUNTIME")

    with TTFont(BytesIO(data), lazy=True) as face:
        names = face["name"]
        if (names.getBestFamilyName() != FAMILY or
                "SIL Open Font License, Version 1.1" not in (names.getDebugName(13) or "")):
            raise ValueError("FONT_LICENSE")
        cmap = face.getBestCmap()
        if not cmap:
            raise ValueError("FONT_CMAP")
        supported = {cp for cp, glyph in cmap.items() if glyph and glyph != ".notdef"}

    # Open the same verified bytes with FreeType. Never consult system font fallback.
    face = ImageFont.truetype(BytesIO(data), 16, layout_engine=ImageFont.Layout.BASIC)
    if face.getname()[0] != FAMILY:
        raise ValueError("FONT_SUBSTITUTION")
    return expected, data, supported


def inspect_font(assets):
    try:
        return _load(assets)[0]
    except (ImportError, OSError, AttributeError, RuntimeError) as error:
        raise ValueError("FONT_UNAVAILABLE") from error


@contextmanager
def _freetype(data, supported):
    from PIL import Image, ImageDraw, ImageFont
    from text42 import _font

    def raster(family, height, alphabet):
        if family != FAMILY or not 10 <= height <= 80 or not 1 <= len(alphabet) <= 80:
            raise ValueError("GLYPH_LIMIT")
        face = ImageFont.truetype(BytesIO(data), height, layout_engine=ImageFont.Layout.BASIC)
        face.set_variation_by_axes([400])
        glyphs = {}
        for char in alphabet:
            if ord(char) not in supported:
                raise ValueError("MISSING_GLYPH")
            tile = Image.new("L", (2 * height, 2 * height))
            ImageDraw.Draw(tile).text((height, round(1.4 * height)), char,
                                      font=face, anchor="ms", fill=255)
            ink = np.asarray(tile)
            cols = np.flatnonzero((ink > 25).any(axis=0))
            if not cols.size:
                raise ValueError("EMPTY_GLYPH")
            glyphs[char] = ink[:, cols[0]:cols[-1] + 1].copy()
        return glyphs

    # _draw imports raster for each line. Only this single-job worker may bind it.
    if not guard.active or threading.current_thread() is not threading.main_thread():
        raise ValueError("NO_MEDIA_GUARD")
    original = _font.raster
    try:
        _font.raster = raster
        yield
    finally:
        _font.raster = original


def render(text, updated, image, assets):
    from text42.edit import _draw

    keys = text.validate(updated, expected_digest=updated["digest"])
    page = next((p for p in updated["layout"]["pages"] if p["page_id"] == "source"), None)
    if (not page or image.dtype != np.uint8 or
            image.shape != (page["display_height"], page["display_width"], 3) or
            text._pixels(image) != page["pixel_digest"]):
        raise ValueError("WRONG_SOURCE")
    info = dict(page_id="source", source_id=page["source_id"], input_digest=page["pixel_digest"],
                project_digest=updated["digest"], font=None)

    def keep(reason):
        return image.copy(), dict(info, status="unavailable" if reason else "unchanged",
                                  reason=reason, output_digest=page["pixel_digest"], changed_pixels=0)

    edits = updated["edits"]
    if not edits:
        return keep(None)
    if len(edits) != 1 or edits[0]["page_id"] != "source":
        return keep("invalid_edit_scope")
    edit = edits[0]
    out = image.copy()
    try:
        checksum, data, supported = _load(assets)
        info["font"] = dict(family=FAMILY, sha256=checksum, license="OFL-1.1")
        with _freetype(data, supported):
            reason = _draw(out, keys["source", edit["layer_id"]], edit["text"], FAMILY)
        if reason:
            return keep(reason)
    except (EngineError, ImportError, OSError, ValueError, AttributeError, RuntimeError):
        return keep("font_unavailable")
    return out, dict(info, status="preview", output_digest=text._pixels(out),
                     changed_pixels=int(np.count_nonzero(np.any(out != image, axis=2))))
