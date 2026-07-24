---
"@flowwright/cli": patch
---

Fix `flow --version` printing `0.0.0`. The version is now read from the package's own `package.json` at runtime, so it stays in sync with releases instead of a hardcoded literal.
