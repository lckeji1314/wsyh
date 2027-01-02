"""Single shared public analysis path used by the CLI, tests and future adapters."""
from __future__ import annotations

from contextlib import contextmanager, closing
from fractions import Fraction
from pathlib import Path
import shutil
import time

from .common.cache import StageCache
from .common.errors import check_cancel, EngineError
from .common.intervals import Span
from .common.jobs import Job, publish
from .common.mapping import Link, TimelineMapping
from .common.models import AnalysisRequest
from .common.serialization import dumps, file_digest, local_source, read_json, write_json, wire_tick
from .common.timebase import MediaClock, ms_value
from .common.versions import INDEX_VERSION, runtime_info
from . import media

ROLES = ("first", "middle", "last", "representative")


def _quality_preview(image):
    if max(image.shape[:2]) <= 384:
        return image
    import cv2
    h, w = image.shape[:2]
    factor = 384 / max(h, w)
    return cv2.resize(image, (max(1, round(factor*w)), max(1, round(factor*h))),
                      interpolation=cv2.INTER_AREA)


def _file_mark(path):
    st = path.stat()
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns


def _wire_meta(meta, source_hash):
    data = dict(meta, source_id=source_hash)
    for key in ("start_pts", "duration_ts", "container_start_us", "stream_start_us"):
        if key in data:
            data[key] = wire_tick(data[key])
    data["audio_streams"] = [
        {k: wire_tick(v) if k in ("start_pts", "duration_ts", "start_time_us") else v
         for k, v in stream.items()}
        for stream in meta["audio_streams"]
    ]
    return data


class AnalysisSession:
    def __init__(self, req: AnalysisRequest, job: Job):
        self.req = req
        self.job = job
        self.source = local_source(req.source)
        self.mark = _file_mark(self.source)
        self.cache = StageCache(req.cache_dir, enabled=req.use_cache, cancel=job.cancelled)
        self.provisional = None
        self._continuous_decoder_starts = 0
        self.decode_route = "strict"
        self.fallback = None
        job.emit("probe", 0, "读取媒体和工具版本")
        with job.timed("probe"):
            self.versions = runtime_info()
            self.meta = media.probe(self.source, req.stream_index, cancel=job.cancelled)
        with job.timed("fingerprint"):
            self.hash = file_digest(self.source, job.cancelled)
        self.verify_source()
        self.index_key = {
            "version": INDEX_VERSION, "sha256": self.hash, "source": self.meta["source_id"],
            "stream": self.meta["stream_index"], "probe": self.versions["ffprobe"]["build_id"],
        }

    def verify_source(self):
        try:
            if _file_mark(self.source) == self.mark:
                return
        except OSError:
            pass
        raise EngineError("SOURCE_CHANGED", "检测期间源文件发生变化", stage="input")

    def _index(self, folder):
        with media.build_index(self.source, self.meta, folder / "frames.bin",
                               cancel=self.job.cancelled) as idx:
            MediaClock(idx, self.meta, self.job.cancelled)

    def _stream_index(self, folder):
        """Consume all pixels once; publish nothing after an unverifiable timestamp."""
        media.index_preflight(self.meta)
        job = self.job
        timescale = Fraction(self.meta["time_base"]) * 1_000_000
        origin = self.meta.get("container_start_us") or 0
        pending = job.work / "provisional"
        pending.mkdir()

        def frames():
            previous = None
            self._continuous_decoder_starts += 1
            with closing(media.iter_indexed_frames(
                    self.source, self.meta, folder / "frames.bin", long_edge=self.req.long_edge,
                    cancel=job.cancelled)) as stream:
                for i, stamp, image in stream:
                    if stamp.pts is None or (previous is not None and stamp.pts < previous):
                        raise EngineError("STREAM_INDEX_UNAVAILABLE", "无法验证原始时间顺序",
                                          stage="decode", details={"frame": i})
                    previous = stamp.pts
                    yield i, float((stamp.pts * timescale - origin) / 1000), image

        self._measure_pixels(pending, frames(), 0, self.meta.get("nb_frames") or 0)
        with media.FrameIndex(folder / "frames.bin", self.meta) as index:
            MediaClock(index, self.meta, job.cancelled)
            if len(index) != read_json(pending / "events.json")["stats"]["frames"]:
                raise EngineError("STREAM_INDEX_UNAVAILABLE", "流式分析与索引帧数不符", stage="decode")
        self.provisional = pending

    @contextmanager
    def timeline(self):
        self.job.emit("index", 0.03, "建立或验证展示帧索引")
        whole = all(x is None for x in self.req.selection().values())
        streaming = self.req.decode == "stream" and whole
        if self.req.decode == "stream" and not whole:
            self.fallback = {"reason": "clip_requires_global_index"}
        with self.job.timed("index_and_detection" if streaming else "index"):
            if streaming:
                key = {**self.index_key, "ffmpeg": self.versions["ffmpeg"]["build_id"]}
                try:
                    folder = self.cache.ensure("index", key, ("frames.bin",), self.job.work, self._stream_index)
                except EngineError as exc:
                    if exc.code != "STREAM_INDEX_UNAVAILABLE":
                        raise
                    streaming = False
                    self.fallback = {"code": exc.code, "message": exc.message, **exc.details}
                    self.job.emit("fallback", 0.05, "流式时序无法确认，重新执行严格验证")
                else:
                    self.index_key = key
                    self.decode_route = "stream" if self.provisional else "cached_stream_index"
            if not streaming:
                folder = self.cache.ensure("index", self.index_key, ("frames.bin",), self.job.work, self._index)
            idx = media.FrameIndex(folder / "frames.bin", self.meta)
        with idx:
            clock = MediaClock(idx, self.meta, self.job.cancelled)
            yield clock, clock.select(**self.req.selection())

    def _measure_pixels(self, folder, pixels, start, expected, *, source_end=True):
        from .detection import detect
        from .detection.keyframes import KeyframeBank
        import cv2
        cv2.setNumThreads(1)
        cv2.ocl.setUseOpenCL(False)
        r, job = self.req, self.job
        with KeyframeBank(folder / "quality.bin") as bank:
            def frame_stream():
                with closing(pixels):
                    for i, stamp, img in pixels:
                        if (i - start) % 128 == 0:
                            fraction = min(1.0, (i-start)/expected) if expected else 0
                            job.emit("detect", 0.1 + 0.66*fraction, f"测量展示帧 {i}")
                        bank.add(i, stamp, _quality_preview(img))
                        yield i, stamp, img

            with closing(frame_stream()) as stream:
                data = detect(stream, mode=r.mode, segment_seconds=r.segment_seconds,
                              source_end=source_end)
            bank.finish()
        self.verify_source()
        write_json(folder / "events.json", data)

    def _measure(self, folder, clock, sel):
        if self.provisional:
            for name in ("quality.bin", "events.json"):
                shutil.copyfile(self.provisional / name, folder / name)
            return
        if self.req.decode == "independent":
            import cv2
            from .detection.keyframes import KeyframeBank
            from .media.segments import detect_segmented
            cv2.setNumThreads(1)
            cv2.ocl.setUseOpenCL(False)
            with KeyframeBank(folder / "quality.bin") as bank:
                def visit(i, stamp, img):
                    if (i - sel.frames.start) % 128 == 0:
                        progress = .1 + .66 * (i - sel.frames.start) / sel.frames.length
                        self.job.emit("detect", progress, f"独立解码展示帧 {i}")
                    bank.add(i, stamp, _quality_preview(img))

                data = detect_segmented(self.source, self.meta, clock, sel, mode=self.req.mode,
                                        segment_seconds=self.req.segment_seconds, long_edge=self.req.long_edge,
                                        cancel=self.job.cancelled, on_core_frame=visit)
            self.verify_source()
            write_json(folder / "events.json", data)
            return

        def frames():
            self._continuous_decoder_starts += 1
            with closing(media.iter_frames(
                    self.source, self.meta, clock.index, long_edge=self.req.long_edge,
                    start=sel.frames.start, end=sel.frames.end, cancel=self.job.cancelled)) as decoded:
                for i, image in decoded:
                    yield i, float(clock.us(i) / 1000), image

        self._measure_pixels(folder, frames(), sel.frames.start, sel.frames.length,
                             source_end=sel.frames.end == len(clock.index))

    def measurements(self, clock, sel):
        from .detection.keyframes import KeyframeBank
        r = self.req
        if not self.provisional:
            self.job.emit("detect", 0.1, "计算镜头边界及关键帧特征")
        if r.decode == "independent":
            self.decode_route = "independent"
        key = {**self.index_key, "engine": self.versions, "mode": r.mode, "decode": r.decode,
               "long_edge": r.long_edge, "segment_seconds": r.segment_seconds,
               "range": [sel.frames.start, sel.frames.end], "clip_origin": str(sel.origin_us)}
        with self.job.timed("detection_and_features"):
            folder = self.cache.ensure("measurement", key, ("events.json", "quality.bin"), self.job.work,
                                       lambda dest: self._measure(dest, clock, sel))
        data = read_json(folder / "events.json")
        if data["stats"]["frames"] != sel.frames.length:
            raise EngineError("FRAME_COUNT_MISMATCH", "解码画面数与索引不符", stage="detect")
        if r.decode != "independent":
            from .media.segments import segment_spans
            data["stats"]["segments"] = sum(1 for _ in segment_spans(clock, sel, r.segment_seconds))
            # Count attempted pixel passes, including an abandoned stream before strict fallback.
            data["stats"]["decoder_starts"] = self._continuous_decoder_starts
            data["stats"]["segmentation"] = "continuous"
        else:
            data["stats"]["segmentation"] = "independent"
            if self.cache.events["measurement"] == "hit":
                data["stats"]["original_decoder_starts"] = data["stats"]["decoder_starts"]
                data["stats"]["decoder_starts"] = 0
        cuts = [item["frame"] for item in data["boundaries"]]
        for item in data["boundaries"]:
            i = item["frame"]
            item.update(pts=wire_tick(clock.index[i].pts), source_ms=clock.ms(i),
                        clip_ms=ms_value(clock.us(i) - sel.origin_us))
        data["cuts"] = cuts
        data["hard_cuts"] = [item["frame"] for item in data["boundaries"] if item["type"] == "hard"]
        self.job.emit("keyframes", 0.77, "选择首帧、中帧、末帧和代表帧")
        shots = []
        with self.job.timed("keyframes"), KeyframeBank.open_existing(folder / "quality.bin") as bank:
            for n, span in enumerate(sel.frames.split(cuts)):
                check_cancel(self.job.cancelled, "keyframes")
                a, b = span.start, span.end
                end_us = min(clock.us(b), sel.end_us)
                middle = clock.midpoint_frame(span, end_us=end_us)
                roles = bank.select(a, b, float(end_us/1000), sample_ms=r.sample_ms, exact_middle=middle)
                if n == 0:
                    data["opening"] = bank.opening(b, ms_value(end_us), following_cut=bool(
                        data["boundaries"] and data["boundaries"][0]["type"] == "hard"))
                before = data["boundaries"][n - 1]["score"] if n else None
                after = data["boundaries"][n]["score"] if n < len(cuts) else None
                scores = [v for v in (before, after) if v is not None]
                shots.append({
                    "index": n+1, "shot_id": f"{self.hash[:16]}-{self.meta['stream_index']}-{a}-{b}",
                    "start_frame": a, "end_frame": b, "start_ms": clock.ms(a), "end_ms": ms_value(end_us),
                    "clip_start_ms": ms_value(clock.us(a) - sel.origin_us),
                    "clip_end_ms": ms_value(end_us - sel.origin_us),
                    "confidence": min(scores) if scores else None,
                    "confidence_basis": "weaker_boundary_score" if scores else "no_internal_boundary",
                    **roles,
                })
        data["shots"] = shots
        data["confidence_type"] = "heuristic_score_not_probability"
        return data

    def export(self, dest, clock, numbers):
        if not numbers:
            return {}
        with self.job.timed("jpeg_export"):
            self.job.emit("images", 0.83, "按全局展示帧编号回取图片")
            files = media.export_frames(self.source, self.meta, clock.index, sorted(numbers),
                                        dest / "thumbs", long_edge=self.req.image_edge,
                                        cancel=self.job.cancelled)
            if set(files) != set(numbers):
                raise EngineError("INCOMPLETE_EXPORT", "图片数量与计划不一致", stage="images")
            return {str(k): "thumbs/" + v for k, v in sorted(files.items())}

    def _mapping(self, sel):
        a, b = round(sel.origin_us), round(sel.end_us)
        if b <= a:
            return TimelineMapping(()).to_dict()
        link = Link("input-selection", "trim", self.hash, self.hash, Span(a, b), Span(0, b-a))
        return TimelineMapping((link,)).to_dict()

    def result(self, clock, sel):
        result = {"status": "ok", "versions": self.versions, "sha256": self.hash,
                  "media": _wire_meta(self.meta, self.hash), "timeline": clock.summary(),
                  "selection": sel.to_dict(), "mapping": self._mapping(sel),
                  "frame_exact": True, "warnings": []}
        if not result["mapping"]["links"]:
            # A duplicate PTS can define a nonempty frame interval with no
            # elapsed time. Preserve the requested lineage without inventing
            # a positive display duration or a rounded microsecond link.
            result["warnings"].append("no_distinct_microsecond_span")
            result["frame_mapping"] = {
                "unit":"frame", "source_id":self.hash, "stream_index":self.meta["stream_index"],
                "source":[sel.frames.start,sel.frames.end], "clip":[0,sel.frames.length]}
        return result

    def finish(self, data, clock, sel, dest, *, save_index=True):
        warnings = data["warnings"]
        data["decode_route"] = self.decode_route
        if self.fallback:
            warnings.append("strict_decode_fallback")
            data["fallback"] = self.fallback
        if clock.end_basis.startswith("estimated"):
            warnings.append("estimated_end_time")
        if clock.summary()["estimated_pts"]:
            warnings.append("estimated_presentation_time")
        if clock.summary()["duplicate_pts"]:
            warnings.append("ambiguous_repeated_timestamp")
        if self.cache.invalid:
            warnings.append("rebuilt_corrupt_cache")
        if dest is not None and save_index:
            self.job.emit("index_export", 0.94, "写入逐帧索引")
            with self.job.timed("index_export"):
                data["frame_index"] = "frame_index.jsonl"
                with (dest / "frame_index.jsonl").open("x", encoding="utf-8", newline="\n") as output:
                    for i in range(sel.frames.start, sel.frames.end):
                        if not i % 512:
                            check_cancel(self.job.cancelled, "index_export")
                        output.write(dumps(clock.ref(i, sel)) + "\n")
        self.verify_source()
        self.job.emit("commit", 0.99, "核验并提交完整输出")
        data["cache"] = {"stages": self.cache.events, "invalid": self.cache.invalid}
        data["elapsed_s"] = round(time.monotonic() - self.job.started, 6)
        data["timings_s"] = self.job.timings
        if dest is not None:
            write_json(dest / "result.json", data)
        check_cancel(self.job.cancelled, "commit")
        return data


@contextmanager
def _publication(req, job):
    def before_commit():
        session.verify_source()
        check_cancel(lambda: job.cancelled(force=True), "commit")

    # Validate the destination before opening the media. Recheck after the timeline closes.
    with publish(req.out, before_commit=before_commit) as dest:
        session = AnalysisSession(req, job)
        yield session, dest


def analyze(req: AnalysisRequest, job: Job):
    with _publication(req, job) as (session, dest):
        with session.timeline() as (clock, sel):
            data = session.result(clock, sel)
            measurements = session.measurements(clock, sel)
            data["warnings"].extend(measurements.pop("warnings", ()))
            data.update(measurements)
            data["settings"] = {**req.settings(), "images": req.images, "image_edge": req.image_edge}
            numbers = set()
            if req.images != "none":
                for shot in data["shots"]:
                    if req.images == "all":
                        numbers.update(shot["samples"])
                    if req.images in ("all", "anchors"):
                        numbers.update(shot[k] for k in ROLES[:3])
                    if req.images in ("all", "representative"):
                        numbers.add(shot["representative"])
            data["images"] = session.export(dest, clock, numbers)
            return session.finish(data, clock, sel, dest)


def inspect_or_extract(req, job, numbers, times, *, policy="display", extract=False):
    if extract and not req.out:
        raise EngineError("OUTPUT_REQUIRED", "导出帧需要 --out", stage="input")
    if not numbers and not times:
        raise EngineError("FRAME_REQUIRED", "需要帧号或时间", stage="input")
    with _publication(req, job) as (session, dest):
        with session.timeline() as (clock, sel):
            selected = list(dict.fromkeys([*numbers, *(clock.locate(t, policy=policy) for t in times)]))
            data = session.result(clock, sel)
            data["frames"] = [clock.ref(i, sel) for i in selected]
            if extract:
                data["images"] = session.export(dest, clock, selected)
            return session.finish(data, clock, sel, dest, save_index=False)
