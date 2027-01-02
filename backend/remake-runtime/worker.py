"""Only the two compiled-in operations are dispatchable, never a request path."""
from pathlib import Path
import runpy
import sys


def ocr_packages():
    """Load only interpreter-owned packages, without .pth or sitecustomize hooks."""
    if not sys.flags.no_site or not sys.flags.isolated:
        raise RuntimeError("REQUIRE_ISOLATED_OCR_INTERPRETER")
    # Do not import a stale bytecode cache alongside verified OCR sources.
    sys.pycache_prefix = str(Path(__file__).resolve().parent / "ocr-cache")
    # Before Python 3.14, -S leaves sys.prefix pointing at the base install.
    # The venv executable itself can be a symlink to that install on Linux.
    binary_dir = Path(sys.executable).parent
    prefix = Path(sys.prefix).resolve(strict=True)
    for candidate in (binary_dir, binary_dir.parent):
        if (candidate / "pyvenv.cfg").is_file():
            prefix = candidate.resolve(strict=True)
            if prefix == prefix.parent:
                raise RuntimeError("INVALID_OCR_ENVIRONMENT")
            sys.prefix = sys.exec_prefix = str(prefix)
            break
    if sys.platform == "win32":
        paths = [prefix / "Lib/site-packages"]
    else:
        paths = [prefix / f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages"]
        if prefix == Path("/usr"):
            paths.append(prefix / "lib/python3/dist-packages")
    for path in paths:
        if path.is_dir() and path.resolve().is_relative_to(prefix):
            sys.path.append(str(path))


if sys.argv[1:] == ["product_ocr"]:
    ocr_packages()
sys.path.insert(0, str(Path(__file__).resolve().parent))
import guard


def main(operation):
    started = False
    try:
        with guard.media():
            if not (3, 11) <= sys.version_info[:2] < (3, 15):
                return 78
            import cv2
            import numpy
            if int(numpy.__version__.split(".")[0]) not in (1, 2) or int(cv2.__version__.split(".")[0]) != 4:
                return 78
            cv2.setNumThreads(1)
            cv2.ocl.setUseOpenCL(False)
            from engine.common.versions import implementation_id, runtime_info
            if implementation_id() != guard.FROZEN:
                raise ValueError("changed clock")
            if operation == "video":
                from engine.common.errors import EngineError
                try:
                    tools = runtime_info()
                except EngineError:
                    return 78
                for binary in ("ffmpeg", "ffprobe"):
                    if tools[binary]["version"].split()[2].split(".")[0] not in ("6", "7", "8"):
                        return 78
                started = True
                import video
                try:
                    video.run(Path.cwd(), tools)
                except ValueError as error:
                    # Never pass decoder output, paths or arbitrary exception text to clients.
                    if str(error) not in ("A42_REVIEW", "NO_CLEAN_SAMPLE", "UNREPRESENTABLE_SHOT_MS",
                                          "UNVERIFIED_CUTS", "SOURCE_SPAN", "SHOT_LIMIT", "FRAME_LIMIT"):
                        raise
                    guard.save(Path.cwd() / "result.json", {"rejected": str(error)})
            elif operation == "product_ocr":
                started = True
                if guard.sha(guard.BASE / "f51.py") != "baaeb30ef06eb2fbfc79d4e0b271009a36e8e36f3319392f5aca2ab18dc05dda":
                    raise ValueError("changed product adapter")
                import products
                products.ROOT = Path.cwd()
                sys.argv = [str(guard.BASE / "product_ocr" / "worker.py")]
                runpy.run_path(sys.argv[0], run_name="__main__")
            else:
                raise ValueError("invalid operation")
    except (ImportError, OSError):
        if not started:
            return 78
        raise
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
