from __future__ import annotations

import os
import threading
import time
from collections import defaultdict, deque


class SlidingWindowLimiter:
    def __init__(self, max_requests: int = 60, window_seconds: int = 60) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            bucket = self._hits[key]
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - bucket[0])))
                return False, retry_after
            bucket.append(now)
            # Prune idle buckets occasionally to keep memory bounded
            if len(self._hits) > 2000:
                stale = [k for k, q in self._hits.items() if not q or q[-1] < cutoff]
                for k in stale[:500]:
                    self._hits.pop(k, None)
            return True, 0


def _int_env(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, "").strip() or default)
        return v if v > 0 else default
    except ValueError:
        return default


api_limiter = SlidingWindowLimiter(
    max_requests=_int_env("RATE_LIMIT_MAX_REQUESTS", 60),
    window_seconds=_int_env("RATE_LIMIT_WINDOW_SECONDS", 60),
)
