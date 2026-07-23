import { Module } from "@nestjs/common";
import { ProviderInstallationsController } from "./provider-installations.controller.js";
import { ProviderDeliveriesController } from "./provider-deliveries.controller.js";
import { RepositoryLinkController } from "./repository-link.controller.js";
import { GitHubCallbackController } from "./github-callback.controller.js";
import { GitHubWebhookController } from "./github-webhook.controller.js";
import { GitLabCallbackController } from "./gitlab-callback.controller.js";
import { GitLabWebhookController } from "./gitlab-webhook.controller.js";

/** Source-control provider integration routes. */
@Module({
  controllers: [ProviderInstallationsController, ProviderDeliveriesController, RepositoryLinkController, GitHubCallbackController, GitHubWebhookController, GitLabCallbackController, GitLabWebhookController],
})
export class ProvidersModule {}
