import { Module } from "@nestjs/common";
import { ProjectsController } from "./projects.controller.js";
import { WorkspaceProjectsController } from "./workspace-projects.controller.js";

@Module({
  controllers: [ProjectsController, WorkspaceProjectsController],
})
export class ProjectsModule {}
