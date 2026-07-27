import { pipeline, stage, sh } from "@flowwright/core";

// Prints a marker so a test knows the stage is actually running, then sleeps long
// enough to be interrupted. Used by the cancellation e2e.
export default pipeline({
  name: "e2e-slow",
  stages: [
    stage("Slow", async () => {
      await sh([process.execPath, "-e", "process.stdout.write('slow-started\\n'); setTimeout(() => {}, 30000)"]);
    }),
  ],
});
