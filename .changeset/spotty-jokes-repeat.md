---
"@flowwright/server-host": patch
"@flowwright/worker-host": patch
---

The container image runs as non-root and declares a healthcheck.

Both entrypoints now run as uid 1000 (`node`) instead of root, `/data` is a declared
volume, and the image carries a `HEALTHCHECK` against the public `/healthz` that
honours a non-default `PORT`.

**Upgrading an existing deployment needs one command.** A `data` volume created by an
earlier image is root-owned, and the server will exit with `unable to open database
file` until it is chowned:

```console
docker compose down
docker run --rm -v <project>_data:/data alpine chown -R 1000:1000 /data
docker compose up -d
```

A fresh volume needs nothing — Docker initialises it from the image with the right
ownership. `--user 0:0` restores the old behaviour if you need to defer the
migration; set it on the server and every worker.

The worker serves no HTTP, so the image's healthcheck does not apply to it —
`compose.yml` disables it there, and a bare `docker run` of the worker wants
`--no-healthcheck`.
