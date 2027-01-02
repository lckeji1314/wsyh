"""Rea Video, Copyright 2026 JuneYaooo, Apache License 2.0.

https://github.com/JuneYaooo/rea-video/blob/fc2879f92e7392311aa312bbba2fe5c1a7c30362/rea_video/audio.py
See ../licenses/REA-LICENSE and ../licenses/REA-NOTICE.
Modified for D07: isolated only _peaks and its NumPy import. No I/O,
models, other Rea modules or localization. Function unchanged.
"""
import numpy as np


def _peaks(env: np.ndarray, min_gap: int, thr: float) -> np.ndarray:
    if len(env) < 3:
        return np.array([], int)
    c = np.where((env[1:-1] > env[:-2]) & (env[1:-1] >= env[2:]) & (env[1:-1] > thr))[0] + 1
    picked: list[int] = []
    for i in c[np.argsort(-env[c])]:
        if all(abs(i - p) >= min_gap for p in picked):
            picked.append(int(i))
    return np.array(sorted(picked), int)
