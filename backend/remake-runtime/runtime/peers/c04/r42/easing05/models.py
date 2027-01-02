"""Scalar motion models for one continuous segment, implemented with NumPy.

u is elapsed PTS divided by segment duration. Progress is relative to the two
observed endpoints, so neither input y nor the replay is clipped to [0, 1].
Only model parameters are estimated here. Selection, sample sufficiency and
fallback to the original observations belong to the segment layer.
"""

from itertools import product

import numpy as np


_SIMPLE = ("linear", "ease_in", "ease_out", "ease_in_out")
_KEYS = {
    "cubic_bezier": ("x1", "y1", "x2", "y2"),
    "spring": ("omega", "zeta"),
    "bounce": ("restitution",),
}


def _vector(values, name):
    a = np.asarray(values, dtype=float)
    if a.ndim != 1 or not np.isfinite(a).all():
        raise ValueError(f"{name} must be a finite one-dimensional array")
    return a


def _time(u):
    u = _vector(u, "u")
    if np.any((u < 0) | (u > 1)):
        raise ValueError("normalized elapsed time must lie in [0, 1]")
    return u


def _basis(u, x1, x2):
    """Invert monotone x(t) for all rows, including vertical tangents."""
    a, b, c = 1 + 3 * (x1 - x2), 3 * (x2 - 2 * x1), 3 * x1
    lo = np.zeros((len(x1), len(u)))
    hi = np.ones_like(lo)
    for _ in range(44):
        t = (lo + hi) * 0.5
        x = ((a * t + b) * t + c) * t
        # Keep exact roots fixed, notably t=1/2 for x1=1, x2=0.
        lo = np.where(x <= u, t, lo)
        hi = np.where(x >= u, t, hi)
    t = np.where((u == 0) | (u == 1), u, (lo + hi) * 0.5)
    return 3 * (1 - t)**2 * t, 3 * (1 - t) * t**2, t**3


def _spring(u, q):
    """Unit step from rest, omega in radians per segment, zeta damping ratio."""
    s = q[:, :1] * np.append(u, 1.0)
    z = q[:, 1:2]
    response = np.empty_like(s)
    low = z[:, 0] <= 1
    # sinc provides the analytic limit at critical damping.
    a = z[low] * s[low]
    b = np.sqrt(1 - z[low]**2) * s[low]
    response[low] = -np.expm1(-a) + np.exp(-a) * (
        2 * np.sin(b / 2)**2 - a * np.sinc(b / np.pi)
    )
    if np.any(~low):
        # Two real decaying modes, arranged to avoid growing exponentials.
        h = np.sqrt(z[~low]**2 - 1)
        slow = 1 / (z[~low] + h)
        a = slow * s[~low]
        response[~low] = -np.expm1(-a) + (
            np.exp(-a) * slow * np.expm1(-2 * h * s[~low]) / (2 * h)
        )
    end = response[:, -1:]
    # An undamped oscillation ending back at zero has no endpoint scale.
    return response[:, :-1] / np.where(end > 1e-12, end, np.nan)


def _bounce(u, q):
    """Gravity drop followed by impacts with a constant velocity ratio."""
    r = q[:, :1]
    fall = (1 - r) / (1 + r)
    # Impact n occurs at 1 - 2*r**n / (1+r), n=1,2,... . Locate its
    # following parabola without iterating through tiny late impacts.
    rem = np.maximum(1 - u, np.finfo(float).eps) * (1 + r) / 2
    n = np.maximum(1, np.floor(np.log(rem) / np.log(r)))
    speed = r**n
    phase = np.clip((1 - rem / speed) / (1 - r), 0, 1)
    return np.where(u < fall, (u / fall)**2, 1 - 4 * speed**2 * phase * (1 - phase))


def evaluate(kind, params, u):
    """Replay one model on a 1-D array of normalized times. Ease laws are quadratic."""
    u = _time(u)
    if kind == "linear":
        return u.copy()
    if kind == "ease_in":
        return u**2
    if kind == "ease_out":
        return u * (2 - u)
    if kind == "ease_in_out":
        return np.where(u < 0.5, 2 * u**2, 1 - 2 * (1 - u)**2)
    if kind not in _KEYS:
        raise ValueError(f"unknown curve kind {kind!r}")
    try:
        q = np.array([[float(params[k]) for k in _KEYS[kind]]])
    except (KeyError, ValueError, TypeError, OverflowError) as exc:
        raise ValueError(f"invalid {kind} parameters") from exc
    if not np.isfinite(q).all():
        raise ValueError("curve parameters must be finite")
    if kind == "cubic_bezier":
        x1, y1, x2, y2 = q[0]
        if not (0 <= x1 <= 1 and 0 <= x2 <= 1):
            raise ValueError("Bezier x controls must lie in [0, 1]")
        a, b, c = _basis(u, q[:, :1], q[:, 2:3])
        return (y1 * a + y2 * b + c)[0]
    if kind == "spring":
        if q[0, 0] <= 0 or q[0, 1] < 0:
            raise ValueError("spring requires omega > 0 and zeta >= 0")
        replay = _spring(u, q)[0]
        if not np.isfinite(replay).all():
            raise ValueError("spring endpoint cannot normalize the response")
        return replay
    if not 0 < q[0, 0] < 1:
        raise ValueError("bounce requires 0 < restitution < 1")
    return _bounce(u, q)[0]


def _bezier_profile(u, y, w, q):
    # For fixed time controls the other two controls enter linearly.
    x1, x2 = q[:, :1], q[:, 1:2]
    a, b, c = _basis(u, x1, x2)
    aa, ab, bb = (a * a) @ w, (a * b) @ w, (b * b) @ w
    ay, by = (a * (y - c)) @ w, (b * (y - c)) @ w
    det = aa * bb - ab**2
    good = det > 1e-12 * (aa + bb)**2
    # If only one interior time is available, two controls are unidentified.
    # Keep the linear diagonal instead of inventing extreme control points.
    y1 = np.divide(ay * bb - by * ab, det, where=good, out=q[:, 0].copy())
    y2 = np.divide(by * aa - ay * ab, det, where=good, out=q[:, 1].copy())
    return a * y1[:, None] + b * y2[:, None] + c, np.column_stack((x1, y1, x2, y2))


def _fit(profile, grid, step, y, w):
    """Coarse search then a bounded weighted Gauss-Newton step with backtracking."""
    low, high = grid.min(axis=0), grid.max(axis=0)
    root_w = np.sqrt(w)

    def best(points):
        curves, params = profile(points)
        loss = ((curves - y)**2) @ w
        loss[~np.isfinite(loss)] = np.inf
        i = int(np.argmin(loss))
        return loss[i], points[i], curves[i], params[i]

    loss, p, curve, params = best(grid)
    for iteration in range(12):
        if loss < 1e-18:
            break
        delta = np.diag(1e-5 * np.maximum(1, np.abs(p)))
        plus, minus = np.minimum(p + delta, high), np.maximum(p - delta, low)
        fwd, rev = np.split(profile(np.vstack((plus, minus)))[0], 2)
        jac = ((fwd - rev) / np.diag(plus - minus)[:, None]).T
        if not np.isfinite(jac).all():
            break
        move = np.linalg.lstsq(jac * root_w[:, None], (y - curve) * root_w, rcond=1e-9)[0]
        # Coordinate steps also permit progress near impact corners and bounds.
        radius = np.diag(step) * 0.5**(iteration + 1)
        moves = np.vstack((move, move / 2, move / 4, move / 8, radius, -radius))
        trial = best(np.clip(p + moves, low, high))
        if trial[0] < loss:
            loss, p, curve, params = trial
        elif np.max(np.abs(move)) < 1e-8:
            break
    return params.tolist()


def candidates(u, y, weights, *, search=None):
    """Return JSON-safe (kind, params) candidates on the actual time samples.

    The short-segment search bounds are omega 0.5..40, zeta 0..3 and bounce
    restitution 0.05..0.9. A candidate alone is no evidence of a reliable fit.
    Optional search restricts the expensive parameter searches. Closed-form
    models are always returned, and the public default still runs every fit.
    """
    u, y, w = _time(u), _vector(y, "y"), _vector(weights, "weights")
    if len(u) < 2 or u.shape != y.shape or u.shape != w.shape or np.ptp(u) == 0:
        raise ValueError("need matching arrays with at least two distinct times")
    if np.any(w <= 0):
        raise ValueError("weights must be positive")
    w = w / np.max(w)
    w /= np.sum(w)
    out = [(name, {}) for name in _SIMPLE]
    if search is not None and not search:
        return out
    x = np.linspace(0, 1, 7)
    omega = np.r_[0.5, np.arange(1.0, 41.0)]
    zeta = [0, .03, .07, .12, .18, .25, .33, .42, .52, .65, .8, 1, 1.3, 1.7, 2.2, 3]
    searches = (
        ("cubic_bezier", lambda p: _bezier_profile(u, y, w, p),
         np.array(list(product(x, x))), [1/6, 1/6]),
        ("spring", lambda p: (_spring(u, p), p),
         np.array(list(product(omega, zeta))), [1.0, .1]),
        ("bounce", lambda p: (_bounce(u, p), p),
         np.linspace(.05, .9, 86)[:, None], [.01]),
    )
    for name, profile, grid, step in searches:
        if search is not None and name not in search:
            continue
        params = _fit(profile, grid, step, y, w)
        out.append((name, dict(zip(_KEYS[name], params))))
    return out
