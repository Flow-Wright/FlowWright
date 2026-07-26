// The grammar lives in @flowwright/core so validateExecutionPlan can reject a bad
// duration at author time instead of throwing mid-run. Re-exported here to keep
// @flowwright/runtime's public surface unchanged.
export { parseDuration } from "@flowwright/core";
