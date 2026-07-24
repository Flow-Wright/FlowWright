import { Module } from "@nestjs/common";
import { AdminNotificationsController, NotificationsController, WorkspaceNotificationChannelsController, WorkspaceNotificationDefaultsController } from "./notifications.controller.js";

@Module({
  controllers: [NotificationsController, WorkspaceNotificationDefaultsController, WorkspaceNotificationChannelsController, AdminNotificationsController],
})
export class NotificationsModule {}
