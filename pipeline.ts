/**
 * FlowWright's own CI pipeline — FlowWright testing itself.
 *
 *   pnpm install && flow run   (CI: `node apps/cli/dist/cli.js run -j 4`)
 *
 * The verify gate as a real DAG:
 *
 *   Build ──> Typecheck ┐
 *         ├─> Test       ├─(checks)─> Smoke
 *         └─> i18n      ┘
 *   GraphCheck (independent — runs alongside Build)
 *
 * `parallel(..., { join: "checks" })` fans the three checks out after Build and
 * joins them into a `checks` barrier that Smoke depends on. GraphCheck needs
 * nothing, so the scheduler runs it concurrently with everything else. The
 * `post.always` handler drops a run marker via plugin-std into `.flowwright/`.
 */
import { pipeline, stage, sh, parallel } from "@flowwright/core";
import { writeFile } from "@flowwright/plugin-std";

export default pipeline({
  name: "flowwright-ci",
  stages: [
    stage("Build", { id: "build", run: async () => {
      await sh`pnpm -r build`;
    } }),

    ...parallel(
      [
        stage("Typecheck", { id: "typecheck", run: async () => {
          await sh`pnpm -r typecheck`;
        } }),
        stage("Test", { id: "test", run: async () => {
          // Blank GITHUB_STEP_SUMMARY for the vitest children so they skip their
          // per-package summary blocks; the flow reporter still writes ours.
          await sh(["pnpm", "-r", "test"], { env: { GITHUB_STEP_SUMMARY: "" } });
        } }),
        stage("i18n", { id: "i18n", run: async () => {
          await sh`pnpm i18n:check`;
        } }),
      ],
      { needs: ["build"], join: "checks" },
    ),

    // Independent of the build — validates the Nx project graph edges.
    stage("GraphCheck", { id: "graph-check", run: async () => {
      await sh(["node", "scripts/check-nx-graph.mjs"]);
    } }),

    // Boots the built server + web and checks SPA routing + /api/me auth states.
    stage("Smoke", { id: "smoke", needs: ["checks"], run: async () => {
      await sh(["node", "scripts/smoke.mjs"]);
    } }),
  ],
  post: {
    always: async () => {
      await writeFile(".flowwright/last-ci.txt", "flowwright-ci ran\n");
    },
  },
});
