"""CPU camera measurement for ordered windows. No media I/O."""
from .stream import CameraStream, observe_windows, observe_windowed, iter_windows

__all__ = ["CameraStream","observe_windows","observe_windowed","iter_windows"]
