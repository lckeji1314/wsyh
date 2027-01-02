# R4.1 portable adaptation. Retain the original strict JSON reader only. No branch directories.
import json
from engine.common.errors import EngineError
from .contracts import require

def unique(rows):
    obj=dict(rows)
    require(len(rows)==len(obj), "DUPLICATE_JSON_FIELD")
    return obj


def read_line(text):
    def invalid(_):
        raise EngineError("INVALID_NUMBER","Expected finite JSON",stage="product")
    return json.loads(text,object_pairs_hook=unique,parse_constant=invalid)
