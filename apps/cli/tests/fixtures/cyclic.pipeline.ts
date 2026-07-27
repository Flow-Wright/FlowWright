import { pipeline, stage, sh } from "@flowwright/core";

// Deliberately invalid: a -> b -> a. The plan builds fine (needs are not resolved
// at plan time), so only the validator catches it.
export default pipeline({
  name: "cyclic",
  stages: [
    stage("a", { needs: ["b"], run: async () => { await sh([process.execPath, "-e", ""]); } }),
    stage("b", { needs: ["a"], run: async () => { await sh([process.execPath, "-e", ""]); } }),
  ],
});
