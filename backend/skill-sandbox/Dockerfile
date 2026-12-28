# Build from a locally reviewed, digest-pinned python:3.13-slim base.
# No package downloads or application source are needed.
ARG PYTHON_BASE
FROM ${PYTHON_BASE}
COPY --chmod=0444 runner.py /opt/skill/runner.py
WORKDIR /tmp
USER 65532:65532
ENTRYPOINT ["/usr/bin/timeout","--signal=KILL","13s","/usr/local/bin/python3","-I","-S","-B","-u","/opt/skill/runner.py"]
