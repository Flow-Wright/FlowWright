import { Module } from "@nestjs/common";
import { AdminController } from "./admin.controller.js";
import { AdminEmailController } from "./admin-email.controller.js";
import { AdminNetworkController } from "./admin-network.controller.js";
import { AdminServiceAccountsController } from "./admin-service-accounts.controller.js";
import { AdminSourceControlController } from "./admin-source-control.controller.js";
import { AdminUsersController } from "./admin-users.controller.js";
import { AdminWorkerIdentitiesController } from "./admin-worker-identities.controller.js";
import { AnnouncementsController } from "./announcements.controller.js";

@Module({
  controllers: [AdminController, AdminUsersController, AdminServiceAccountsController, AdminWorkerIdentitiesController, AdminSourceControlController, AdminNetworkController, AdminEmailController, AnnouncementsController],
})
export class AdminModule {}
