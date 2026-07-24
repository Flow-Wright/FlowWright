import { pipeline, stage, sh } from "@flowwright/core";

const noop = () => sh([process.execPath, "-e", "0"]);

export default pipeline({
  name: "e2e-parallel",
  stages: [
    stage("Setup", async () => void (await noop())),
    stage("Lint", { needs: ["setup"], run: async () => void (await noop()) }),
    stage("Test", { needs: ["setup"], run: async () => void (await noop()) }),
    stage("Build", { needs: ["lint", "test"], run: async () => void (await noop()) }),
  ],
});
