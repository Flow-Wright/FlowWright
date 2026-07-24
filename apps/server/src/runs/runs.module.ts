import { Module } from "@nestjs/common";
import { RunsController } from "./runs.controller.js";
import { WorkspaceRunsController } from "./workspace-runs.controller.js";
import { InternalRunsController } from "./internal-runs.controller.js";

@Module({
  controllers: [RunsController, WorkspaceRunsController, InternalRunsController],
})
export class RunsModule {}
