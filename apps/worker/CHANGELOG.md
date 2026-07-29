# @flowwright/worker-host

## 0.1.1

### Patch Changes

- bae995c: Config files reject what they cannot use, instead of silently ignoring it.

  - **An unknown key is now an error, at any depth.** The schemas stripped unrecognised
    keys, so `secuirty:` or `operational.retention.maxAgeDay` booted clean and did
    nothing. Every typo is reported at once, with its dotted path.
  - **The worker's `policy:` is validated.** It was cast, not parsed — so
    `forbidCommand:` (singular) was accepted and enforced nothing. A policy is a
    security control; a misspelled rule that reports no error is worse than no policy,
    because you believe you are covered. Rules are now checked against the thirteen the
    engine enforces, and the worker refuses to start on a bad one.
  - **`security.credentialProviders` is gone from the server file.** It was never read.
    Credentials are resolved by the worker, just-in-time before the declaring stage —
    declare providers in `flowwright.worker.yaml`.

  Two things a config may contain today that will now fail to boot, both of which were
  already doing nothing: `security.sourceControl` (provider apps are admin-managed and
  DB-backed) and `resources.projects[].secrets` (project credentials are created
  through the API, never declared in the file).

- bae995c: The container image runs as non-root and declares a healthcheck.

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

- Updated dependencies [5414086]
- Updated dependencies [8f2af60]
- Updated dependencies [2a1217e]
- Updated dependencies [bae995c]
- Updated dependencies [ee5a2b9]
- Updated dependencies [bae995c]
- Updated dependencies [5edd243]
- Updated dependencies [d3cf79e]
- Updated dependencies [e00c98c]
  - @flowwright/core@0.2.0
  - @flowwright/runtime@0.2.0
  - @flowwright/control-plane@0.1.1
  - @flowwright/store-postgres@0.1.1
  - @flowwright/executor-k8s@0.1.1
  - @flowwright/store-s3@0.1.1
  - @flowwright/outbound-network@0.1.1
