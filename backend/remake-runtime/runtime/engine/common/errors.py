"""Stable machine-readable errors shared across the worker and media layer."""
from __future__ import annotations

from typing import Any


class EngineError(Exception):
    """A domain failure. Never serialize a traceback in an ordinary job result."""

    def __init__(self, code: str, message: str, *, stage: str = "engine",
                 details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.stage = stage
        self.details = details or {}

    def to_dict(self) -> dict[str, Any]:
        return {"status": "error", "error": {
            "code": self.code, "message": self.message,
            "stage": self.stage, "details": self.details,
        }}


def check_cancel(cancel, stage: str) -> None:
    if cancel and cancel():
        raise EngineError("CANCELLED", "分析任务已取消", stage=stage)
