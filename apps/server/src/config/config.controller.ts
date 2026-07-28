/**
 * `GET /api/config` plus `PATCH /api/config` runtime-editable settings. GET is
 * a safe, non-secret summary — booleans, counts, already-public
 * numbers; never token/secret values, keys, env, or private paths. Editable values
 * (retention / rate limit / log level / concurrency) are reported *live* from their
 * runtime object or the persisted override, not the boot snapshot.
 */
import { Body, Controller, Get, Inject, Patch } from "@nestjs/common";
import type { RunStore } from "@flowwright/runtime";
import { permissionsForRole, type MfaPolicy, type RegistrationMode, type ServerConfigDto, type ThemeMode, type UiLocale } from "@flowwright/api-contract";
import {
  countMfaEnrollment,
  effectiveAuthMode,
  effectiveMfaPolicy,
  effectiveRegistrationMode,
  effectiveEnforceTheme,
  effectiveDefaultLocale,
  effectiveDefaultTimezone,
  effectiveLogLevel,
  effectiveOnboardingDismissed,
  effectiveRetentionPolicy,
  effectiveTheme,
  hasRetentionPolicy,
  serverConfigSources,
  updateServerConfig,
  type AuthMode,
  type AuthProvider,
  type Logger,
  type Principal,
  type RateLimiter,
  type RetentionPolicy,
  type ServiceContext,
} from "@flowwright/control-plane";
import { AUTH_PROVIDER, CONFIG_FACTS, LOGGER, RATE_LIMITER, RETENTION, SERVICE_CTX, STORE } from "../common/tokens.js";
import { RequirePermission } from "../auth/require-permission.js";
import { RequireStepUp } from "../auth/mfa-route.js";
import { CurrentPrincipal, actorOf } from "../auth/principal.js";
import { unwrap } from "../common/service-result.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The build-time/config-time facts createNestHost knows but the controller can't derive. */
export interface ServerConfigFacts {
  authMode: AuthMode;
  /** Boot-default MFA policy; overridable via file/UI. */
  mfaPolicy: MfaPolicy;
  /** Boot-default self-service registration mode; overridable via file/UI. */
  registrationMode: RegistrationMode;
  webhookConfigured: boolean;
  secretKeyConfigured: boolean;
  rateLimitConfigured: boolean;
  workersMode: "in-process" | "delegated";
  concurrency: number;
  workerProtocol: number;
  artifactQuotaBytes?: number;
  /** Configured listen port (default 4317 when the host doesn't supply one, e.g. tests). */
  port: number;
  /** Whether the port was set by the config file (vs the environment). */
  portFromFile: boolean;
  /** Absolute data directory (a private path) — surfaced to admins only. */
  dataDir?: string;
  /** Boot default for the web UI theme (overridable via file/UI). */
  defaultTheme: ThemeMode;
  /** Boot default for whether the theme is enforced (overridable via file/UI). */
  enforceTheme: boolean;
  defaultLocale: UiLocale;
  /** Boot default for the instance-wide display timezone (IANA), or null. */
  defaultTimezone: string | null;
}

@Controller("api/config")
export class ConfigController {
  constructor(
    @Inject(AUTH_PROVIDER) private readonly auth: AuthProvider,
    @Inject(STORE) private readonly store: RunStore,
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(RETENTION) private readonly retention: RetentionPolicy | undefined,
    @Inject(CONFIG_FACTS) private readonly facts: ServerConfigFacts,
  ) {}

  @Get()
  async config(@CurrentPrincipal() principal: Principal | null): Promise<ServerConfigDto> {
    const configured = await this.auth.configured();
    const ret = await effectiveRetentionPolicy(this.store, this.retention ?? {});
    // Concurrency is editable, so report the live pool size (queue) when present.
    const concurrency = (await this.ctx.queue?.stats())?.concurrency ?? this.facts.concurrency;
    // The data dir is a private path: only admins (settings:admin) see it.
    const isAdmin = principal !== null && permissionsForRole(principal.role).includes("settings:admin");
    return {
      auth: {
        mode: await effectiveAuthMode(this.store, this.facts.authMode),
        configured,
        open: !configured,
        users: await this.store.countUsers(),
        mfaPolicy: await effectiveMfaPolicy(this.store, this.facts.mfaPolicy),
        // Only administrators receive enrolled/non-enrolled human counts.
        ...(isAdmin ? await countMfaEnrollment(this.store) : {}),
        registration: await effectiveRegistrationMode(this.store, this.facts.registrationMode),
      },
      infra: {
        port: this.facts.port,
        portSource: this.facts.portFromFile ? "file" : "env",
        ...(isAdmin && this.facts.dataDir !== undefined ? { dataDir: this.facts.dataDir } : {}),
        // A PATCH mutates the shared context, so return the live effective value.
        externalBaseUrl: this.ctx.externalBaseUrl ?? null,
      },
      security: {
        webhookConfigured: this.facts.webhookConfigured,
        secretKeyConfigured: this.facts.secretKeyConfigured,
        rateLimitConfigured: this.rateLimiter.enabled,
        ...(this.rateLimiter.options !== undefined ? { rateLimit: this.rateLimiter.options } : {}),
      },
      runtime: {
        workersMode: concurrency > 0 ? "in-process" : "delegated",
        concurrency,
        workerProtocol: this.facts.workerProtocol,
        // Report the effective level (persisted override wins), so it's correct
        // even when the host runs without a real logger injected (tests).
        logLevel: await effectiveLogLevel(this.store, this.logger.level),
      },
      retention: {
        ...(ret.maxArtifactBytes !== undefined ? { artifactQuotaBytes: ret.maxArtifactBytes } : {}),
        ...(ret.keepPerProject !== undefined ? { keepPerProject: ret.keepPerProject } : {}),
        ...(ret.maxAgeMs !== undefined ? { maxAgeDays: Math.round(ret.maxAgeMs / DAY_MS) } : {}),
        // Whether a sweep would prune anything: run deletion is opt-in, so with
        // no limits set GC is a no-op. Hardcoding true made the Storage tab's
        // status field and the Run-GC disabled state both meaningless.
        gcAvailable: hasRetentionPolicy(ret),
      },
      ui: {
        defaultTheme: await effectiveTheme(this.store, this.facts.defaultTheme),
        enforceTheme: await effectiveEnforceTheme(this.store, this.facts.enforceTheme),
        defaultLocale: await effectiveDefaultLocale(this.store, this.facts.defaultLocale),
        defaultTimezone: await effectiveDefaultTimezone(this.store, this.facts.defaultTimezone),
      },
      onboardingDismissed: await effectiveOnboardingDismissed(this.store),
      sources: await serverConfigSources(this.store),
    };
  }

  /** Update the runtime-editable config (retention / rate limit / log level / concurrency). */
  @Patch()
  @RequireStepUp()
  @RequirePermission("settings:admin")
  async update(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<ServerConfigDto> {
    unwrap(
      await updateServerConfig({ ...this.ctx, actor: actorOf(principal) }, body, {
        limiter: this.rateLimiter,
        logger: this.logger,
        ...(this.ctx.queue !== undefined ? { queue: this.ctx.queue } : {}),
        // externalBaseUrl lives on the shared context; mutate it live so the derived
        // provider URLs + run links reflect the change immediately.
        setExternalBaseUrl: (v) => {
          if (v !== undefined) (this.ctx as { externalBaseUrl?: string }).externalBaseUrl = v;
          else delete (this.ctx as { externalBaseUrl?: string }).externalBaseUrl;
        },
      }),
    );
    return this.config(principal);
  }
}
