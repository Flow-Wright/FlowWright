---
"@flowwright/web": patch
---

Two places where the UI described something the server doesn't do.

- **The MFA control can now express `required_privileged`.** `MfaPolicy` has three
  values and the server implements all three, but the settings control was binary:
  it rendered `required_privileged` as "on" and wrote back only `required_all` or
  `optional`. An instance scoped to privileged accounts by config file or API was
  therefore **silently widened to every human** the next time an admin toggled MFA
  off and on. All three are now selectable, and the "this will lock people out"
  confirmation fires on any move to a stricter policy rather than only on the jump
  to `required_all`.
- **The empty-workspace screen no longer promises an invitation.** There is no
  invite anywhere in the product — no token, no pending membership, no email; a
  membership row requires an existing user id. The copy now says an administrator
  has to add your account to a workspace, which is what actually has to happen.
