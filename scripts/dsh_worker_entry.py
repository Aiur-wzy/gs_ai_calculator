"""Frozen equivalent of python -m genshin_app.dsh_plugin_worker."""

from genshin_app.dsh_plugin_worker.__main__ import main

if __name__ == "__main__":
    raise SystemExit(main())
