/**
 * Root module of the Nest control-plane host.
 *
 * The module is configured with already-constructed domain dependencies (store,
 * auth provider, server info) via `forRoot`, rather than constructing them
 * itself: opening the store involves an async migration + the node:sqlite
 * re-exec dance that belongs in the bootstrap, and keeping construction out of
 * the module proves the domain can be hosted without Nest reaching into it.
 */
import { Module, type DynamicModule } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AdminModule } from "./admin/admin.module.js";
import { AuditModule } from "./audit/audit.module.js";
import { NotificationsModule } from "./notifications/notifications.module.js";
import { AuthGuard } from "./auth/auth.guard.js";
import { AuthModule } from "./auth/auth.module.js";
import { PermissionGuard } from "./auth/permission.guard.js";
import { AppDependenciesModule, type AppModuleDeps } from "./common/app-dependencies.module.js";
import { ConfigModule } from "./config/config.module.js";
import { FallbackModule } from "./fallback/fallback.module.js";
import { RateLimitGuard } from "./guards/rate-limit.guard.js";
import { HealthModule } from "./health/health.module.js";
import { CredentialsModule } from "./credentials/credentials.module.js";
import { ProjectsModule } from "./projects/projects.module.js";
import { WorkspacesModule } from "./workspaces/workspaces.module.js";
import { RunsModule } from "./runs/runs.module.js";
import { SystemModule } from "./system/system.module.js";
import { WebhooksModule } from "./webhooks/webhooks.module.js";
import { WorkersModule } from "./workers/workers.module.js";
import { ProvidersModule } from "./providers/providers.module.js";

@Module({})
export class AppModule {
  static forRoot(deps: AppModuleDeps): DynamicModule {
    return {
      module: AppModule,
      // FallbackModule is last: its wildcard route is the lowest-priority match,
      // so every specific controller route above wins.
      imports: [AppDependenciesModule.forRoot(deps), HealthModule, AuthModule, RunsModule, ProjectsModule, WorkspacesModule, CredentialsModule, WorkersModule, SystemModule, AuditModule, NotificationsModule, AdminModule, WebhooksModule, ProvidersModule, ConfigModule, FallbackModule],
      providers: [
        // Global guards run in registration order: rate-limit first, then
        // AuthGuard populates the principal, then PermissionGuard enforces any
        // @RequirePermission. Order matters — limit, then auth, then authz.
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    };
  }
}
