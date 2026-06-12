# Contributing to Tokenbrook Vale

Thanks for helping out! This is a small project; the workflow is simple.

## Dev setup

- **Server / hook (Go):** Go 1.25+. The module lives in `server/`
  (`tokenbrook`); the pure-Go SQLite driver is fetched on first build — no
  cgo, no system SQLite.
- **Character generator (Python):** Python 3.11 (see `.python-version`) with
  Pillow:

  ```sh
  python -m venv .venv
  .venv/bin/pip install -r requirements.txt
  ```

## Run the tests

```sh
cd server && go test ./...
```

## Regenerate the texture atlas

```sh
.venv/bin/python build.py --atlas-only   # rewrites web/assets/
```

Note: `web/assets/` is **committed build output** so the repo works without
Python. Only regenerate it when you actually change the sprites or generator,
and commit the result in the same PR.

## Pull requests

- Run `gofmt` on Go changes and make sure `go test ./...` passes.
- Keep PRs focused — one change per PR, with a short description of why.
