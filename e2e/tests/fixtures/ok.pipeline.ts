import { pipeline, stage, sh } from "@flowwright/core";

export default pipeline({
  name: "e2e-app",
  stages: [
    stage("Greet", async () => {
      await sh([process.execPath, "-e", "process.stdout.write('e2e-ran')"]);
    }),
  ],
});
