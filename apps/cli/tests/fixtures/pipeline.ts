import { pipeline, stage, sh } from "@flowwright/core";

export default pipeline({
  name: "fixture",
  stages: [
    stage("Greet", async () => {
      await sh([process.execPath, "-e", "process.stdout.write('hi-from-fixture')"]);
    }),
  ],
});
