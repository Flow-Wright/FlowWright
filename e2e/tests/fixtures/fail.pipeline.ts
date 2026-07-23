import { pipeline, stage, sh } from "@flowwright/core";

export default pipeline({
  name: "e2e-fail",
  stages: [
    stage("Boom", async () => {
      await sh([process.execPath, "-e", "process.exit(3)"]);
    }),
  ],
});
