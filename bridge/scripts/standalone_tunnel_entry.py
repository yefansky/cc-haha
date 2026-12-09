"""PyInstaller entry: reuse the CLI without altering its wire protocol."""
from cc_haha_tunnel.__main__ import main

if __name__ == "__main__":
    raise SystemExit(main())
