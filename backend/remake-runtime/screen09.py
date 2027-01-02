"""Optional preflight on additional R4.2 reference arrays. Never issues a SKU verdict."""
import numpy as np
from f09_product.appearance import pixel_id
from f09_product.contracts import identifier,require

VERSION="09-supplement-1"


def _shared_contour(plate,view):
    """A sufficient reason for review in lossless, aligned crops. Absence proves nothing."""
    if view.shape!=plate.shape:return False
    # Two matching adjacent colour samples across a non-flat edge. Use strips
    # with one row of context. A single ambiguous edge only removes evidence.
    for y in range(0,len(plate),64):
        tile=plate[y:y+65]
        equal=(tile==view[y:y+65]).all(2)
        for axis in (0,1):
            left,right=(slice(None,-1),slice(1,None)) if axis==0 else (
                (slice(None),slice(None,-1)),(slice(None),slice(1,None)))
            both=equal[left]&equal[right]
            if np.any(both & np.any(tile[left]!=tile[right],axis=2)):return True
    return False


def select(candidates,*,approved,expected_scope,asset_scope,role,known_views=None):
    """Return the usable subset and reasons. Host retains independent, role-specific pins.

    Caller passes the currently valid scope digest and the digest held when the assets
    were acquired. Never grant consent or derive the approved registry from candidates.
    Scope must bind target/version/round and for plates the shot/pose and validity.
    For a failed required role the host must withhold identity, never substitute a view.
    """
    require(role in ("sku","alternate","empty") and isinstance(candidates,dict) and
            len(candidates)<=12 and isinstance(approved,dict),"INVALID_REFERENCE_SET")
    if known_views is None:known_views={}
    require(isinstance(known_views,dict) and len(known_views)<=12,"INVALID_REFERENCE_SET")
    usable,blocked={},{}
    for key,frame in candidates.items():
        require(identifier(key),"REFERENCE_ID")
        if not (isinstance(expected_scope,str) and len(expected_scope)==64 and
                all(c in "0123456789abcdef" for c in expected_scope) and expected_scope==asset_scope):
            reason="stale_or_unbound_scope"
        elif key not in approved:
            reason="unregistered_for_role"
        elif not (isinstance(frame,np.ndarray) and frame.ndim==3 and frame.shape[2]==3 and
                  frame.dtype==np.uint8 and 0<frame.size<=72_000_000):
            reason="invalid_pixels"
        else:
            copy=frame.copy()
            copy.flags.writeable=False
            if pixel_id(copy)!=approved[key]:
                reason="pixel_drift"
            elif role=="empty" and any(_shared_contour(copy,v) for v in known_views.values()):
                reason="possible_foreground_in_plate"
            else:
                usable[key]=copy
                continue
        blocked[key]=reason
    return usable,blocked
