"""Run one private DSH worker. The host owns both ends of the stdio session."""
import argparse
import sys
from pathlib import Path

from .protocol import (
    HELLO_LIMIT,
    MAX_FRAME,
    WorkerError,
    decode_request,
    failure,
    read_frame,
    write_frame,
)
from .service import Worker


def serve(worker, source, sink):
    while True:
        try:
            raw = read_frame(source, MAX_FRAME if worker.hello else HELLO_LIMIT)
            if raw is None:
                return 0
            try:
                response = worker.dispatch(decode_request(raw))
            except WorkerError as exc:
                response = failure(None, exc)
            write_frame(sink, response)
        except (EOFError, BrokenPipeError, OSError):
            return 2


def main(argv=None):
    parser = argparse.ArgumentParser(description="Genshin official DSH worker")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--database", type=Path)
    source.add_argument("--history-only", action="store_true", help="Open saved calculation packages without a live database.")
    parser.add_argument("--immutable-database", action="store_true",
                        help="Open the verified, component-owned database generation without writing lock sidecars.")
    parser.add_argument("--state-dir", required=True, type=Path)
    args = parser.parse_args(argv)
    worker = Worker(args.database, args.state_dir, immutable_database=args.immutable_database)
    try:
        return serve(worker, sys.stdin.buffer, sys.stdout.buffer)
    finally:
        worker.close()


if __name__ == "__main__":
    raise SystemExit(main())
