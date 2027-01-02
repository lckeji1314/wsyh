"""The plugin only consumes the existing frozen engine via its public inputs."""
from __future__ import annotations
import hashlib
from pathlib import Path
import json

VERSION = '01.41.0-rc4'
ENGINE = 'c0106cc04ad5a5b85b8ca0f293d0b1c16ab84a0ec11452211826fbfe611b20b8'
PREVIOUS = '5a33bf33ab3b6d3dd4694217346889df62a59b6064398ad02444c0c2870dc8d0'
SCHEMA = 'wsyh.m01.r41.v1'
MODES = ('baseline', 'visual')


def sha(path):
    with Path(path).open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def fingerprint(item):
    body = json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(',', ':'),
                      allow_nan=False).encode('utf8')
    return hashlib.sha256(body).hexdigest()


def sources():
    directory = Path(__file__).resolve().parent
    return {p.name: sha(p) for p in sorted(directory.glob('*.py'))}


def verify_engine():
    from engine.common.versions import implementation_id, ALGORITHM_VERSION, __version__
    implementation_id.cache_clear()
    if (__version__, ALGORITHM_VERSION, implementation_id()) != ('0.1.3','01.15',ENGINE):
        raise ValueError("M01_WRONG_PARENT")
    return ENGINE


LOADED = sources()
