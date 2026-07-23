import { Module } from "@nestjs/common";
import { MetricsScrapeGuard } from "../auth/metrics-scrape.guard.js";
import { SystemController } from "./system.controller.js";

@Module({
  controllers: [SystemController],
  providers: [MetricsScrapeGuard],
})
export class SystemModule {}
