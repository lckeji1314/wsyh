# R4.1 portable adaptation. Load only verified C05 runtime functions and recheck the exact peer closure. No test imports.
from pathlib import Path
from engine.common.serialization import file_digest
from f09_product.contracts import require

C=Path(__file__).resolve().parents[2]/"c04"

def versions():
    return {p.relative_to(C.parent).as_posix():file_digest(p)
            for sub in ("easing05","layers05") for p in sorted((C/sub).glob("*.py"))}

def begin():
    before=versions()
    import easing05, layers05
    from easing05.multichannel import fit_channels
    for package in (easing05,layers05):
        require(Path(package.__file__).resolve() == C/package.__name__/"__init__.py", "MODULE_COLLISION")
    require(before and before==versions(), "UPSTREAM_CHANGED")
    return (fit_channels,), layers05, before

def end(before):
    require(before==versions(), "UPSTREAM_CHANGED")
