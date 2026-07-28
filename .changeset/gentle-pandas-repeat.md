---
"@flowwright/api-contract": patch
"@flowwright/control-plane": patch
"@flowwright/server-host": patch
"@flowwright/web": patch
---

Credential and source-control fixes, mostly things that reported success while
doing nothing.

- **Rotating a provider-backed credential is refused instead of silently doing
  nothing.** `rotateCredential` never checked `provider`, so rotating an `env`,
  `file` or `vault` credential returned 200, wrote an encrypted value onto a row
  that stores none by design, and left the resolver still calling the external
  provider. It now fails with `credentials.providerBacked`.
- **A create body carrying both `provider` and `value` is rejected.** The
  provider-backed arm of the credential union is tried first and wasn't strict, so
  Zod stripped `value` and the submitted secret vanished behind a 200.
- **Toggling any installation scan option no longer wipes `branchFilter`.** The
  three checkboxes send only the flag they changed, and the absent field was
  coerced to null on every save — clearing a filter that can be set at install time
  and has no UI to restore it. An absent value now means "leave it alone"; an
  explicit null still clears it.
- **The legacy webhook route answers when ingestion fails.** It hijacks the reply
  and started an async ingest with no rejection handler — the same defect already
  fixed in the two provider webhook controllers, whose comments now warn about
  exactly this. A store failure left the provider's connection open until timeout.
- **A credential's "used by" list and its last-used timestamp are written
  reliably.** Both were fire-and-forget, so they drifted from each other and a
  rejection escaped as an unhandled promise.
- **Project credentials show the project's name.** The workspace and project
  credential lists printed the credential's *provider* where the scope name
  belongs — "Project · builtin". The project screen also now hides create, rotate
  and delete from callers without `credential:write`, which those routes require;
  they previously rendered enabled and failed on click.
