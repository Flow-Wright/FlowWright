# Documentation

FlowWright's documentation lives at **https://docs.flowwright.dev**.

| Looking for                | Page                                                     |
| -------------------------- | -------------------------------------------------------- |
| Install and first pipeline | https://docs.flowwright.dev/docs/quickstart               |
| How it works               | https://docs.flowwright.dev/docs/concepts/architecture    |
| The `flow` CLI             | https://docs.flowwright.dev/docs/cli                      |
| Writing a `pipeline.ts`    | https://docs.flowwright.dev/docs/authoring                |
| Plugins                    | https://docs.flowwright.dev/docs/plugins                  |
| Running in CI              | https://docs.flowwright.dev/docs/ci                       |
| Server and workers         | https://docs.flowwright.dev/docs/self-hosting             |
| Reference tables           | https://docs.flowwright.dev/docs/reference                |

Guides used to live in this directory as markdown. They drifted from the code — the
deployment guide had the wrong log stream and the wrong auth model for `/api/health`,
and the configuration guide had the precedence backwards — so they were removed rather
than maintained in two places. Source for the site:
https://github.com/Flow-Wright/FlowWright-docs.

> **`assets/` stays.** The root `README.md` and 21 package READMEs embed the mascot
> badge and the execution-plan diagram from `docs/assets/`. Don't delete this directory
> along with the markdown.
