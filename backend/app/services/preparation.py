"""Bounded CPU workers for large, stateless dataset preparation steps."""

from __future__ import annotations

import asyncio
import multiprocessing
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from typing import ParamSpec, TypeVar


_P = ParamSpec("_P")
_R = TypeVar("_R")
_pool: ProcessPoolExecutor | None = None


async def run_preparation(
    operation: Callable[_P, _R], *args: _P.args, **kwargs: _P.kwargs,
) -> _R:
    """Pass only plain values. The API process owns transactions and job state."""
    global _pool
    if _pool is None:
        # Never fork a server with active database connections or CUDA state.
        _pool = ProcessPoolExecutor(
            max_workers=2, mp_context=multiprocessing.get_context("spawn"),
        )
    pool = _pool
    try:
        return await asyncio.wrap_future(pool.submit(operation, *args, **kwargs))
    except BrokenProcessPool:
        if pool is _pool:
            _pool = None
            pool.shutdown(wait=False, cancel_futures=True)
        raise


async def shutdown_preparation() -> None:
    global _pool
    pool, _pool = _pool, None
    if pool is not None:
        await asyncio.to_thread(pool.shutdown, cancel_futures=True)
