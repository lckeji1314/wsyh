"""A02 small-window API. The caller provides corrected, display-order BGR pixels."""
from .masks import may_link, link_policy
from .analysis import analyze
from .windows import analyze_windowed

__all__ = ["analyze", "analyze_windowed", "may_link", "link_policy"]
