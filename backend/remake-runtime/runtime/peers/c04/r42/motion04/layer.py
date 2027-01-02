"""Only flat, caller-identified foreground on a verified blank sRGB background."""
import numpy as np
from .contracts import integer, require


def linear(c):
    q=np.asarray(c,dtype=float)/255
    return np.where(q<=.04045,q/12.92,((q+.055)/1.055)**2.4)


def layer_config(row):
    if "known_layer" not in row:
        return None
    layer=row["known_layer"]
    require(row.get("method")=="graphic" and isinstance(layer,dict)
            and layer.get("model")=="uniform_linear_rgb","Expected a known flat graphic")
    for name in ("foreground_rgb","background_rgb"):
        v=layer.get(name)
        require(isinstance(v,list) and len(v)==3 and all(integer(i) and i<=255 for i in v),
                "Expected RGB8 foreground and background")
    return layer


def opacity(layer,image,box):
    if not layer or box is None:
        return None, None
    x,y,w,h=box
    if min(w,h)<6:
        return None,{"reason":"tiny_region"}
    bg=linear(layer["background_rgb"])
    direction=linear(layer["foreground_rgb"])-bg
    energy=float(direction@direction)
    if energy<.025:
        return None,{"reason":"low_contrast"}
    pixels=linear(image[y+1:y+h-1,x+1:x+w-1,::-1])
    difference=pixels-bg
    per_pixel=(difference@direction)/energy
    estimate=float(np.median(per_pixel))
    residual=float(np.sqrt(np.mean((difference-estimate*direction)**2)))
    evidence=dict(model=layer["model"],residual=residual,samples=int(per_pixel.size))
    if not -.005<=estimate<=1.005 or residual>.012 or np.ptp(per_pixel)>.05:
        return None,dict(evidence,reason="inconsistent_composite")
    return min(1.,max(0.,estimate)),evidence
