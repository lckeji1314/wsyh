import subprocess
import sys
import time
import uuid


def docker(*args, data=None):
    return subprocess.run(
        ["docker", *args], input=data, stdout=subprocess.PIPE, check=True, timeout=120,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    ).stdout


def wait_for_web(container):
    for _ in range(60):
        result = subprocess.run(
            ["docker", "exec", container, "curl", "-fsS", "http://127.0.0.1:3000/"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        if result.returncode == 0:
            return
        time.sleep(0.5)
    raise RuntimeError(docker("logs", container).decode())


def run(image):
    volume = docker("volume", "create", f"canvas-inspiration-test-{uuid.uuid4().hex}").decode().strip()
    container = ""
    try:
        # Simulate existing user references in both pre-package and packaged layouts.
        # The application upgrade must not delete either copy of these media files.
        docker(
            "run", "--rm", "--pull=never", "--network=none", "--entrypoint=sh",
            "--volume", f"{volume}:/usr/share/nginx/html", image, "-ec",
            """
            cd /usr/share/nginx/html
            mkdir -p inspirations inspiration-thumbs assets
            mkdir -p .canvas-inspirations/releases/legacy/inspirations
            mkdir -p .canvas-inspirations/releases/legacy/inspiration-thumbs/seedance
            ln -s releases/legacy .canvas-inspirations/current
            printf 'manual-media' > inspirations/manual.png
            printf 'manual-thumb' > inspiration-thumbs/manual.webp
            printf 'packaged-media' > .canvas-inspirations/current/inspiration-thumbs/seedance/kept.webp
            printf 'packaged-video' > .canvas-inspirations/current/inspirations/kept.mp4
            printf 'old-catalog' > inspirations/seedance.json
            printf 'old-catalog' > .canvas-inspirations/current/inspirations/manifest.json
            printf 'old-credits' > .canvas-inspirations/current/inspirations/credits.txt
            printf 'previous-asset' > assets/previous-fixture.js
            printf 'stale-asset' > assets/stale-fixture.js
            printf 'assets/previous-fixture.js\\n' > .canvas-assets-current
            touch -t 200001010000 assets/previous-fixture.js assets/stale-fixture.js
            """,
        )
        container = docker(
            "run", "--detach", "--pull=never", "--network=none", "--add-host=backend:127.0.0.1",
            "--volume", f"{volume}:/usr/share/nginx/html", image,
        ).decode().strip()
        wait_for_web(container)
        base = "http://127.0.0.1:3000"

        def http(path, *flags):
            return docker("exec", container, "curl", "-sS", *flags, base + path)

        def status(path, *flags):
            return http(path, *flags, "-o", "/dev/null", "-w", "%{http_code}").decode()

        docker("exec", container, "nginx", "-t")
        docker(
            "exec", container, "sh", "-ec",
            "test ! -e /opt/canvas-release/inspirations; "
            "test ! -e /opt/canvas-release/inspiration-thumbs; "
            "test ! -e /opt/canvas-inspiration-content; "
            "test ! -e /opt/canvas-inspiration-repository; "
            "! command -v canvas-inspiration-store; ! command -v canvas-inspiration-update",
        )
        index = http("/index.html", "-f")
        for path in ("/", "/create"):
            home = http(path, "-f")
            assert b'<div id="root"></div>' in home and b'/assets/' in home
            assert "<title>万世映画</title>".encode() in home and b'<!--#' not in home
        assert status("/_home/head") == "404"
        for path in (
            "/inspirations", "/inspirations/", "/inspirations/user:smoke",
            "/inspirations/user%3Asmoke", "/inspirations/user:smoke/canvas?revision=2",
        ):
            assert http(path, "-f") == index, path
        assert status("/inspirations/user:smoke", "-I") == "200"

        for path in (
            "/inspirations/manifest.json", "/inspirations/seedance.json", "/inspirations/credits.txt",
            "/inspirations/gallery-pool.json", "/inspiration-thumbs/index.html",
            "/inspiration-thumbs/missing.webp",
            "/.canvas-inspirations/current/inspirations/manifest.json",
        ):
            assert status(path) == "404", path

        media = {
            "/inspirations/manual.png": b"manual-media",
            "/inspiration-thumbs/manual.webp": b"manual-thumb",
            "/inspiration-thumbs/seedance/kept.webp": b"packaged-media",
            "/inspirations/kept.mp4": b"packaged-video",
        }
        for path, content in media.items():
            assert http(path, "-f") == content, path
        assert b"content-type: image/webp" in http("/inspiration-thumbs/seedance/kept.webp", "-I").lower()
        assert http("/assets/previous-fixture.js", "-f") == b"previous-asset"
        assert status("/assets/stale-fixture.js") == "404"
        assert docker("exec", container, "cat", "/usr/share/nginx/html/inspirations/seedance.json") == b"old-catalog"
        assert docker("exec", container, "readlink", "/usr/share/nginx/html/.canvas-inspirations/current").strip() == b"releases/legacy"

        docker("restart", container)
        wait_for_web(container)
        assert http("/inspirations/user:smoke/canvas?revision=2", "-f") == index
        for path, content in media.items():
            assert http(path, "-f") == content, path
        assert status("/inspirations/manifest.json") == "404"
        print("PASS offline startup, user inspiration deep links, static asset retention and retired catalogs without deleting referenced media")
    finally:
        if container:
            docker("rm", "--force", container)
        docker("volume", "rm", volume)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 docker/tests/inspiration-web.py <locally-built-web-image>")
    run(sys.argv[1])
