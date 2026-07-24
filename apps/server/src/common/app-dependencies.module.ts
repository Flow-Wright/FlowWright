import { Global, Module, type DynamicModule } from "@nestjs/common";
import type { RunStore } from "@flowwright/runtime";
import {
  createRateLimiter,
  silentLogger,
  type AuthProvider,
  type HealthInfo,
  type Logger,
  type RateLimiter,
  type RetentionPolicy,
  type ServiceContext,
} from "@flowwright/control-plane";
import type { ReloadResult } from "../config-runtime.js";
import type { ServerConfigFacts } from "../config/config.controller.js";
import { AUTH_PROVIDER, CONFIG_FACTS, CONFIG_RELOAD, LOGGER, METRICS_TOKEN, RATE_LIMITER, RETENTION, SERVER_INFO, SERVICE_CTX, STORE, WEBHOOK_SECRET, WEB_ROOT } from "./tokens.js";

export interface AppModuleDeps {
  store: RunStore;
  auth: AuthProvider;
  info: HealthInfo;
  /** Read `ServiceContext` the read controllers hand to the `svc.*` services. */
  ctx: ServiceContext;
  /** Built web app directory for static serving; undefined -> embedded UI. */
  webRoot?: string;
  /** Shared secret for inbound provider webhooks; undefined disables them. */
  webhookSecret?: string;
  /** Per-client rate limiter; undefined disables rate limiting. */
  rateLimiter?: RateLimiter;
  /** Active retention policy: storage quota + manual-GC policy. */
  retention?: RetentionPolicy;
  /** Static, non-secret server-config facts for `GET /api/config`. */
  configFacts?: ServerConfigFacts;
  /** Dedicated Prometheus scrape token for `GET /api/metrics`. */
  metricsToken?: string;
  /** The server logger (for the runtime-editable log level); defaults to silent. */
  logger?: Logger;
  /** Re-read + apply the config file (config-as-code); undefined disables reload. */
  reload?: () => Promise<ReloadResult>;
}

const DEFAULT_CONFIG_FACTS: ServerConfigFacts = {
  authMode: "required",
  mfaPolicy: "optional",
  registrationMode: "closed",
  webhookConfigured: false,
  secretKeyConfigured: false,
  rateLimitConfigured: false,
  workersMode: "delegated",
  concurrency: 0,
  workerProtocol: 1,
  port: 4317,
  portFromFile: false,
  defaultTheme: "dark",
  enforceTheme: false,
  defaultLocale: "en",
  defaultTimezone: null,
};

@Global()
@Module({})
export class AppDependenciesModule {
  static forRoot(deps: AppModuleDeps): DynamicModule {
    const providers = [
      { provide: STORE, useValue: deps.store },
      { provide: AUTH_PROVIDER, useValue: deps.auth },
      { provide: SERVER_INFO, useValue: deps.info },
      { provide: SERVICE_CTX, useValue: deps.ctx },
      { provide: WEB_ROOT, useValue: deps.webRoot },
      { provide: WEBHOOK_SECRET, useValue: deps.webhookSecret },
      { provide: RATE_LIMITER, useValue: deps.rateLimiter ?? createRateLimiter() },
      { provide: RETENTION, useValue: deps.retention },
      { provide: CONFIG_FACTS, useValue: deps.configFacts ?? DEFAULT_CONFIG_FACTS },
      { provide: METRICS_TOKEN, useValue: deps.metricsToken },
      { provide: LOGGER, useValue: deps.logger ?? silentLogger },
      { provide: CONFIG_RELOAD, useValue: deps.reload },
    ];

    return {
      module: AppDependenciesModule,
      providers,
      exports: providers.map((provider) => provider.provide),
    };
  }
}
