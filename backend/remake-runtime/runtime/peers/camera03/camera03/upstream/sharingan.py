# Copyright (c) 2026 Nikolas Faria
# MIT — see ../../licenses/sharingan/LICENSE
# https://github.com/nikolasfaria/video-sharingan/blob/c7c2458335042eddc38b23777e13807ac627e3d1/scripts/camera_track.py
# Modified by WSYH. Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic.
from __future__ import annotations
import cv2
import numpy as np

class Estimator:
    def __init__(self, method="lk"):
        self.method = method
        if method == "orb":
            self.orb = cv2.ORB_create(3000)
            self.bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)

    def pair(self, a, b):
        """Similarity a->b: returns (M 2x3, inliers, candidates) or (None, 0, 0)."""
        if self.method == "orb":
            k1, d1 = self.orb.detectAndCompute(a, None)
            k2, d2 = self.orb.detectAndCompute(b, None)
            if d1 is None or d2 is None:
                return None, 0, 0
            m = self.bf.match(d1, d2)
            if len(m) < 12:
                return None, 0, len(m)
            p0 = np.float32([k1[x.queryIdx].pt for x in m])
            p1 = np.float32([k2[x.trainIdx].pt for x in m])
        else:
            p0 = cv2.goodFeaturesToTrack(a, 800, 0.005, 8, blockSize=7)
            if p0 is None or len(p0) < 12:
                return None, 0, 0
            p1, st, _ = cv2.calcOpticalFlowPyrLK(a, b, p0, None, winSize=(31, 31), maxLevel=4)
            pb, st2, _ = cv2.calcOpticalFlowPyrLK(b, a, p1, None, winSize=(31, 31), maxLevel=4)
            ok = (st.ravel() == 1) & (st2.ravel() == 1) & (np.linalg.norm((p0 - pb).reshape(-1, 2), axis=1) < 0.5)
            p0, p1 = p0[ok].reshape(-1, 2), p1[ok].reshape(-1, 2)
            if len(p0) < 12:
                return None, 0, len(p0)
        M, inl = cv2.estimateAffinePartial2D(p0, p1, method=cv2.RANSAC, ransacReprojThreshold=1.0,
                                             maxIters=4000, confidence=0.999, refineIters=20)
        if M is None:
            return None, 0, len(p0)
        return M, int(inl.sum()), len(p0)
