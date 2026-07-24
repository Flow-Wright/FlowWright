import { rm } from "node:fs/promises";
import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Param, Patch, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  CHALLENGE_COOKIE,
  changePassword,
  clearChallengeCookie,
  completeMfa,
  completeSetup,
  confirmEnroll,
  deleteOwnAccount,
  disableMfa,
  effectiveAuthMode,
  effectiveRegistrationMode,
  enrollMfa,
  firstRunAdmin,
  getMfaStatus,
  issueSessionCookie,
  login,
  logout,
  listLinkableProviders,
  listUserIdentities,
  regenerateRecoveryCodes,
  register,
  rotateOwnToken,
  startAccountLink,
  unlinkUserIdentity,
  sessionCookieValue,
  stepUpMfa,
  updateProfile,
  verifySetupPassword,
  type Principal,
  type RegistrationOutcome,
  type ServiceContext,
  type ServiceError,
} from "@flowwright/control-plane";
import { createRegistrationLimiter, LOGIN_LIMIT, LOGIN_WINDOW_MS, type RegistrationLimiter } from "./registration-limit.js";
import { CONFIG_FACTS, SERVICE_CTX } from "../common/tokens.js";
import type { ServerConfigFacts } from "../config/config.controller.js";
import { unwrap } from "../common/service-result.js";
import { initialAdminPasswordPath } from "./setup-file.js";
import { CurrentPrincipal, actorOf } from "./principal.js";
import { Public } from "./public.js";
import { AllowWhileEnrolling, RequireStepUp } from "./mfa-route.js";

/** Best-effort identity string from a raw registration body, for the identity-keyed
 * limiter bucket only (never persisted or logged). Prefers username, falls back to email. */
function registrationIdentity(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const b = body as { username?: unknown; email?: unknown };
  if (typeof b.username === "string") return b.username;
  if (typeof b.email === "string") return b.email;
  return "";
}

/** Best-effort login name from a raw login body, for the identity-keyed limiter
 * bucket only (never persisted or logged). */
function loginIdentity(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const name = (body as { name?: unknown }).name;
  return typeof name === "string" ? name : "";
}

/** Map a registration ServiceError to a bounded metrics outcome label. */
function registrationOutcome(e: ServiceError): RegistrationOutcome {
  if (e.kind === "invalid") return "invalid";
  if (e.kind === "forbidden") return "closed";
  if (e.kind === "conflict") return e.code === "auth.setupRequired" ? "closed" : "conflict";
  return "error";
}

@Controller("api")
export class AuthController {
  // Dedicated registration abuse boundary. Built once from the server
  // secret so the identity limiter keys are HMAC-digested, never raw.
  private readonly registrationLimiter: RegistrationLimiter;
  // Password brute-force boundary for login and step-up. Independent of the
  // global IP limiter (which is a pass-through unless configured), so password
  // guessing is throttled on default installs too.
  private readonly loginLimiter: RegistrationLimiter;

  constructor(
    @Inject(SERVICE_CTX) private readonly ctx: ServiceContext,
    @Inject(CONFIG_FACTS) private readonly facts: ServerConfigFacts,
  ) {
    this.registrationLimiter = createRegistrationLimiter(this.ctx.secretKey);
    this.loginLimiter = createRegistrationLimiter(this.ctx.secretKey, { limit: LOGIN_LIMIT, windowMs: LOGIN_WINDOW_MS });
  }

  private as(principal: Principal | null): ServiceContext {
    return { ...this.ctx, actor: actorOf(principal) };
  }

  // Mark the session cookie `Secure` when the request reached us over TLS —
  // directly, or via a proxy that set `x-forwarded-proto: https`.
  private isSecure(req: FastifyRequest): boolean {
    if (req.protocol === "https") return true;
    const fwd = req.headers["x-forwarded-proto"];
    const proto = Array.isArray(fwd) ? fwd[0] : fwd;
    return (proto ?? "").split(",")[0]?.trim() === "https";
  }

  @Post("auth/login")
  @Public()
  @HttpCode(200)
  async login(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply): Promise<unknown> {
    if (!this.loginLimiter.check(req.ip, loginIdentity(body))) {
      throw new HttpException({ error: "too many login attempts", code: "auth.loginRateLimited" }, 429);
    }
    const outcome = unwrap(await login(this.as(null), body, { secure: this.isSecure(req) }));
    reply.header("set-cookie", outcome.cookie);
    if (outcome.kind === "mfa_required") return { status: "mfa_required", expiresAt: outcome.expiresAt };
    if (outcome.kind === "enrollment_required") return { status: "enrollment_required", me: outcome.me };
    return { status: "authenticated", me: outcome.me };
  }

  // Public auth-capability discovery for the login/register routes. The
  // only public capability endpoint — it leaks nothing beyond the registration mode
  // and reports `closed` while auth is disabled or first-run setup is incomplete.
  @Get("auth/options")
  @Public()
  async authOptions(): Promise<unknown> {
    const authMode = await effectiveAuthMode(this.ctx.store, this.facts.authMode);
    if (authMode === "disabled" || (await firstRunAdmin(this.ctx.store)) !== null) return { registration: "closed" };
    return { registration: await effectiveRegistrationMode(this.ctx.store, this.facts.registrationMode) };
  }

  // Self-service registration. Public only because no principal exists yet;
  // all authority is assigned server-side (fixed human `member`). Rate-limited by IP
  // and identity before the service runs, and every outcome is counted (bounded labels).
  @Post("auth/register")
  @Public()
  @HttpCode(201)
  async register(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply): Promise<unknown> {
    if (!this.registrationLimiter.check(req.ip, registrationIdentity(body))) {
      this.ctx.metrics?.recordRegistration("limited");
      throw new HttpException({ error: "too many registration attempts", code: "auth.registrationRateLimited" }, 429);
    }
    const result = await register(this.as(null), body, { secure: this.isSecure(req) });
    // Record before unwrap so a rejected attempt still counts, then let unwrap map
    // the ServiceError to the right HTTP status (403/409/400).
    this.ctx.metrics?.recordRegistration(result.ok ? "created" : registrationOutcome(result.error));
    const outcome = unwrap(result);
    reply.header("set-cookie", outcome.cookie);
    if (outcome.kind === "enrollment_required") return { status: "enrollment_required", me: outcome.me };
    return { status: "authenticated", me: outcome.me };
  }

  // Complete the second factor after a password login. Public + challenge-cookie
  // gated (no session exists yet). On success: set the real session cookie and
  // clear the challenge cookie.
  @Post("auth/mfa/complete")
  @Public()
  @HttpCode(200)
  async mfaComplete(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply): Promise<unknown> {
    const challenge = sessionCookieValue(req.headers.cookie, CHALLENGE_COOKIE);
    const result = unwrap(await completeMfa(this.as(null), challenge, body, { secure: this.isSecure(req) }));
    reply.header("set-cookie", [result.cookie, result.clearChallenge]);
    return { status: "authenticated", me: result.me };
  }

  // A non-sensitive endpoint the login page polls to restore the second-factor
  // screen after a refresh: reports whether the challenge cookie is still live.
  @Get("auth/mfa/status")
  @Public()
  async mfaChallengeStatus(@Req() req: FastifyRequest): Promise<unknown> {
    return { pending: sessionCookieValue(req.headers.cookie, CHALLENGE_COOKIE) !== null };
  }

  // Step-up: verify a factor for the current session and refresh its assurance.
  @Post("auth/mfa/step-up")
  @HttpCode(200)
  async mfaStepUp(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    if (!this.loginLimiter.check(req.ip, principal?.id ?? "")) {
      throw new HttpException({ error: "too many attempts", code: "auth.loginRateLimited" }, 429);
    }
    const result = unwrap(await stepUpMfa(this.as(principal), principal, sessionCookieValue(req.headers.cookie), body));
    if (result.newSessionToken !== null) reply.header("set-cookie", issueSessionCookie(result.newSessionToken, this.isSecure(req)));
    return { me: result.me };
  }

  @Get("profile/mfa")
  @AllowWhileEnrolling()
  async mfaStatus(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await getMfaStatus(this.as(principal), principal));
  }

  @Post("profile/mfa/enroll")
  @HttpCode(200)
  @AllowWhileEnrolling()
  async mfaEnroll(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await enrollMfa(this.as(principal), principal, body));
  }

  @Post("profile/mfa/enroll/confirm")
  @HttpCode(200)
  @AllowWhileEnrolling()
  async mfaConfirm(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const result = unwrap(await confirmEnroll(this.as(principal), principal, sessionCookieValue(req.headers.cookie), body));
    if (result.newSessionToken !== null) reply.header("set-cookie", issueSessionCookie(result.newSessionToken, this.isSecure(req)));
    return result.codes;
  }

  // Regenerating codes and disabling MFA re-authenticate at the service with the
  // current password + a live factor, which is the authoritative fresh-factor gate
  // (so no separate step-up, which would ask for a second code).
  @Post("profile/mfa/recovery-codes")
  @HttpCode(200)
  async mfaRecoveryCodes(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await regenerateRecoveryCodes(this.as(principal), principal, body));
  }

  @Delete("profile/mfa")
  @HttpCode(200)
  async mfaDisable(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await disableMfa(this.as(principal), principal, body));
  }

  // Step 1 of onboarding: verify the temporary password so the wizard can fail fast
  // before the account form. Public + first-run-gated; a read, no session issued.
  @Post("setup/verify")
  @Public()
  @HttpCode(200)
  async setupVerify(@Body() body: unknown): Promise<unknown> {
    return unwrap(await verifySetupPassword(this.as(null), body));
  }

  // First-run onboarding: claim the bootstrap admin. Public + first-run-gated (the
  // service verifies the temporary password), so it's usable before any session and
  // is inert once setup has completed. On success the temp-password file is removed.
  @Post("setup")
  @Public()
  @HttpCode(200)
  async setup(@Req() req: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply): Promise<unknown> {
    const result = unwrap(await completeSetup(this.as(null), body, { secure: this.isSecure(req) }));
    reply.header("set-cookie", result.cookie);
    if (this.facts.dataDir !== undefined) {
      await rm(initialAdminPasswordPath(this.facts.dataDir), { force: true });
    }
    return result.me;
  }

  @Post("auth/logout")
  @Public()
  @HttpCode(200)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const result = unwrap(await logout(this.as(principal), sessionCookieValue(req.headers.cookie), principal, { secure: this.isSecure(req) }));
    reply.header("set-cookie", result.cookie);
    return { ok: true };
  }

  @Post("profile/password")
  @HttpCode(200)
  @RequireStepUp()
  async changePassword(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await changePassword(this.as(principal), principal, body));
  }

  @Patch("profile")
  @HttpCode(200)
  @RequireStepUp()
  async updateProfile(@Body() body: unknown, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await updateProfile(this.as(principal), principal, body));
  }

  @Post("profile/token")
  @HttpCode(200)
  @RequireStepUp()
  async rotateToken(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await rotateOwnToken(this.as(principal), principal));
  }

  @Delete("profile")
  @HttpCode(200)
  @RequireStepUp()
  async deleteAccount(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const result = unwrap(await deleteOwnAccount(this.as(principal), principal, { secure: this.isSecure(req) }));
    reply.header("set-cookie", result.cookie);
    return { ok: true };
  }

  /** A user's linked provider identities (source-control account links). */
  @Get("profile/identities")
  async identities(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await listUserIdentities(this.ctx, this.userId(principal)));
  }

  /** Provider apps the user can link an account to. */
  @Get("profile/link-providers")
  async linkProviders(@CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    this.userId(principal);
    return unwrap(await listLinkableProviders(this.ctx));
  }

  /** Begin linking a provider account: returns the OAuth authorize URL to redirect to. */
  @Post("profile/account-link")
  @HttpCode(200)
  async accountLink(@Body() body: { configId?: unknown } | undefined, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    const configId = typeof body?.configId === "string" ? body.configId : "";
    return unwrap(await startAccountLink(this.as(principal), this.userId(principal), configId));
  }

  /** Unlink a provider account. */
  @Delete("profile/identities/:configId")
  @HttpCode(200)
  async unlinkIdentity(@Param("configId") configId: string, @CurrentPrincipal() principal: Principal | null): Promise<unknown> {
    return unwrap(await unlinkUserIdentity(this.as(principal), this.userId(principal), configId));
  }

  /** The account routes require an authenticated user (the global guard enforces auth on
   * these non-`@Public` routes; this narrows the id for the type system). */
  private userId(principal: Principal | null): string {
    if (principal === null || principal.id === undefined) throw new HttpException("authentication required", 401);
    return principal.id;
  }
}
