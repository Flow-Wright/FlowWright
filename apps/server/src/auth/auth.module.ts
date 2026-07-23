import { Module } from "@nestjs/common";
import { AuthController } from "./auth.controller.js";
import { AuthGuard } from "./auth.guard.js";
import { MeController } from "./me.controller.js";
import { MetricsScrapeGuard } from "./metrics-scrape.guard.js";
import { PermissionGuard } from "./permission.guard.js";

@Module({
  controllers: [AuthController, MeController],
  providers: [AuthGuard, PermissionGuard, MetricsScrapeGuard],
  exports: [AuthGuard, PermissionGuard, MetricsScrapeGuard],
})
export class AuthModule {}
