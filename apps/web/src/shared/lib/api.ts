/**
 * Typed client for the FlowWright control-plane API. Every shape comes from
 * `@flowwright/api-contract`, so the UI and server can never silently drift.
 * The browser authenticates with the HttpOnly session cookie set at login;
 * same-origin requests carry it automatically.
 */
import type {
  CancelResultDto,
  CreateProjectRequest,
  MeDto,
  ProjectConfigVersionDto,
  ProjectBranchDto,
  ProjectDetailDto,
  RepoBranchesDto,
  ProjectWithStatusDto,
  QueueStatsDto,
  RunDetailDto,
  RunEventsPageDto,
  ArtifactDto,
  MetricsSummaryDto,
  RunComparisonDto,
  RunQueuedDto,
  RunSummaryDto,
  SearchResultDto,
  CredentialDto,
  CredentialDetailDto,
  StageLogChunkDto,
  StorageUsageDto,
  TestResultsDto,
  WorkerDto,
  WorkerDetailDto,
  WorkerIdentityDto,
  WorkerIdentityTokenDto,
  CreateWorkerIdentityRequest,
  UpdateWorkerIdentityRequest,
  AuditEventDto,
  HealthDto,
  ServerConfigDto,
  AnnouncementDto,
  OutboundProxyConfigDto,
  OutboundProxyTestResultDto,
  SmtpConfigDto,
  UserDto,
  UserTokenDto,
  CreateUserRequest,
  CreateServiceAccountRequest,
  LoginRequest,
  RegisterRequest,
  AuthOptionsDto,
  ChangePasswordRequest,
  SetupRequest,
  UpdateProfileRequest,
  UpdateConfigRequest,
  Role,
  WorkspaceDto,
  WorkspaceWithRoleDto,
  WorkspaceMemberDto,
  WorkspaceRole,
  CreateWorkspaceRequest,
  UpdateWorkspaceRequest,
  WorkspaceMemberRequest,
  WorkspaceUsageDto,
  WorkspaceProjectRequest,
  PageDto,
  ProviderDto,
  ExternalIdentityDto,
  ProviderInstallationDto,
  ProviderRepositoryDto,
  ProviderDeliveryDto,
  ProjectRepositoryLinkDto,
  RepositoryLinkRequest,
  TriggerPolicyRequest,
  SourceControlProviderConfigDto,
  SourceControlProviderTestDto,
  PutSourceControlProviderRequest,
  LoginResponse,
  MfaStatusDto,
  MfaEnrollDto,
  MfaRecoveryCodesDto,
  NotificationPageDto,
  NotificationPatchRequest,
  NotificationPreferencesDto,
  NotificationSubscriptionDto,
  PutNotificationPreferencesRequest,
  CreateNotificationSubscriptionRequest,
  UnreadCountDto,
} from "@flowwright/api-contract";
import { i18n } from "../../i18n";
import { parseApiResponse } from "./response-validation";

/**
 * Validate a high-risk response body against its published schema, but only in
 * development. In production we trust the server and skip the cost; in dev (and
 * under tests) a server/contract drift throws here — a loud, located failure
 * instead of a blank or half-rendered view.
 */
// The browser authenticates with the HttpOnly `fw_session` cookie set at login;
// same-origin requests carry it automatically. (Programmatic clients send an
// `Authorization: Bearer <token>` themselves — they don't go through this client.)
function headers(extra?: Record<string, string>): Record<string, string> {
  return { ...extra };
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: headers() });
  if (!res.ok) throw new ApiRequestError(res.status, await safeError(res));
  return (await res.json()) as T;
}

// The write counterpart of getJson: any non-GET request, with an optional JSON
// body. Omit `body` for the bodyless POST/DELETE endpoints (no content-type
// header is sent then, matching the hand-rolled calls this replaced). Callers
// wrap the result in parseApiResponse(Schema, …) where a schema exists.
async function sendJson<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? headers()
        : headers({ "content-type": "application/json" }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new ApiRequestError(res.status, await safeError(res));
  // Void endpoints reply empty (or 204); parse only when there's a body.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export class ApiRequestError extends Error {
  readonly code?: string;
  readonly params?: Record<string, string | number | boolean | null>;
  constructor(
    readonly status: number,
    value:
      | string
      | {
          message: string;
          code?: string;
          params?: Record<string, string | number | boolean | null>;
        }
  ) {
    super(typeof value === "string" ? value : value.message);
    this.name = "ApiRequestError";
    if (typeof value !== "string") {
      if (value.code !== undefined) this.code = value.code;
      if (value.params !== undefined) this.params = value.params;
    }
  }
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 401;
}

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/** A 403 asking the caller to re-verify MFA before a sensitive mutation. */
export function isMfaStepUpRequired(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === "auth.mfaStepUpRequired";
}

export function apiErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code !== undefined && i18n.exists(error.code, { ns: "errors" }))
      return i18n.t(error.code as never, {
        ns: "errors",
        ...error.params,
        defaultValue: error.message,
      });
    if (error.status === 401)
      return i18n.t("http.unauthorized", { ns: "errors" });
    if (error.status === 403) return i18n.t("http.forbidden", { ns: "errors" });
    if (error.status === 404) return i18n.t("http.notFound", { ns: "errors" });
    return (
      error.message ||
      i18n.t("http.failedWithStatus", { ns: "errors", status: error.status })
    );
  }
  if (error instanceof Error) return error.message;
  return i18n.t("http.failed", { ns: "errors" });
}

async function safeError(
  res: Response
): Promise<{
  message: string;
  code?: string;
  params?: Record<string, string | number | boolean | null>;
}> {
  try {
    const body = (await res.json()) as {
      error?: string;
      code?: string;
      params?: Record<string, string | number | boolean | null>;
    };
    return {
      message: body.error ?? res.statusText,
      ...(body.code !== undefined ? { code: body.code } : {}),
      ...(body.params !== undefined ? { params: body.params } : {}),
    };
  } catch {
    return { message: res.statusText };
  }
}

/** A workspace notification channel; no DTO schema exists in
 * api-contract yet, so the shape is declared here. */
export type NotificationChannelFormat = "generic" | "slack" | "teams";

export interface NotificationChannelDto {
  id: string;
  name: string;
  format: NotificationChannelFormat;
  /** Event-type filter; empty means all deliverable events. */
  events: string[];
  enabled: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastError: string | null;
}

/** Write body for channel create/update. `url` is write-only: required on
 * create, omit on update to keep the stored value (set to rotate). */
export interface NotificationChannelWriteBody {
  name?: string;
  url?: string;
  format?: NotificationChannelFormat;
  events?: string[];
  enabled?: boolean;
}

/** Write body for the outbound-proxy admin routes. `password` is write-only;
 * omit to keep the stored value or set `clearPassword` to remove it. */
export interface UpdateOutboundProxyConfigBody {
  enabled?: boolean;
  url?: string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  noProxy?: string[];
}

export interface UpdateSmtpConfigBody {
  enabled?: boolean;
  host?: string;
  port?: number;
  tls?: "starttls" | "tls" | "none";
  username?: string;
  password?: string;
  clearPassword?: boolean;
  from?: string;
  replyTo?: string;
  externalBaseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
}

export const api = {
  me: async () =>
    parseApiResponse("MeDtoSchema", await getJson<MeDto>("/api/me")),
  async login(body: LoginRequest): Promise<LoginResponse> {
    return parseApiResponse("LoginResponseSchema",
      await sendJson<LoginResponse>("POST", "/api/auth/login", body)
    );
  },
  // Public auth-capability discovery. Fails closed: an older server 404s
  // (or any error), which the login/register routes treat as registration closed.
  async authOptions(): Promise<AuthOptionsDto> {
    try {
      return parseApiResponse("AuthOptionsDtoSchema", await getJson<AuthOptionsDto>("/api/auth/options"));
    } catch {
      return { registration: "closed" };
    }
  },
  // Self-service registration. Reuses the login response shape
  // (authenticated | enrollment_required); the server sets the session cookie.
  async register(body: RegisterRequest): Promise<LoginResponse> {
    return parseApiResponse(
      "LoginResponseSchema",
      await sendJson<LoginResponse>("POST", "/api/auth/register", body)
    );
  },
  // MFA. Completion is challenge-cookie gated (pre-session); the rest run
  // on the browser session cookie.
  async mfaComplete(code: string): Promise<MeDto> {
    const res = await sendJson<{ status: string; me: MeDto }>("POST", "/api/auth/mfa/complete", { code });
    return parseApiResponse("MeDtoSchema", res.me);
  },
  mfaChallengePending: () => getJson<{ pending: boolean }>("/api/auth/mfa/status"),
  async mfaStepUp(code: string): Promise<MeDto> {
    const res = await sendJson<{ me: MeDto }>("POST", "/api/auth/mfa/step-up", { code });
    return parseApiResponse("MeDtoSchema", res.me);
  },
  async mfaStatus(): Promise<MfaStatusDto> {
    return parseApiResponse("MfaStatusDtoSchema", await getJson<MfaStatusDto>("/api/profile/mfa"));
  },
  async enrollMfa(currentPassword: string): Promise<MfaEnrollDto> {
    return parseApiResponse("MfaEnrollDtoSchema", await sendJson<MfaEnrollDto>("POST", "/api/profile/mfa/enroll", { currentPassword }));
  },
  async confirmMfaEnroll(code: string): Promise<MfaRecoveryCodesDto> {
    return parseApiResponse("MfaRecoveryCodesDtoSchema", await sendJson<MfaRecoveryCodesDto>("POST", "/api/profile/mfa/enroll/confirm", { code }));
  },
  async regenerateRecoveryCodes(currentPassword: string, code: string): Promise<MfaRecoveryCodesDto> {
    return parseApiResponse("MfaRecoveryCodesDtoSchema", await sendJson<MfaRecoveryCodesDto>("POST", "/api/profile/mfa/recovery-codes", { currentPassword, code }));
  },
  disableMfa: (currentPassword: string, code: string) =>
    sendJson<void>("DELETE", "/api/profile/mfa", { currentPassword, code }),
  adminResetMfa: (id: string, reason: string) =>
    sendJson<void>("DELETE", `/api/admin/users/${id}/mfa`, { reason }),
  verifySetup: (tempPassword: string) =>
    sendJson<void>("POST", "/api/setup/verify", { tempPassword }),
  async setup(body: SetupRequest): Promise<MeDto> {
    return parseApiResponse("MeDtoSchema",
      await sendJson<MeDto>("POST", "/api/setup", body)
    );
  },
  logout: () => sendJson<void>("POST", "/api/auth/logout"),
  async changePassword(body: ChangePasswordRequest): Promise<MeDto> {
    return parseApiResponse("MeDtoSchema",
      await sendJson<MeDto>("POST", "/api/profile/password", body)
    );
  },
  async updateProfile(body: UpdateProfileRequest): Promise<MeDto> {
    return parseApiResponse("MeDtoSchema",
      await sendJson<MeDto>("PATCH", "/api/profile", body)
    );
  },
  async rotateOwnToken(): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>("POST", "/api/profile/token")
    );
  },
  deleteAccount: () => sendJson<void>("DELETE", "/api/profile"),
  health: async () =>
    parseApiResponse("HealthDtoSchema", await getJson<HealthDto>("/api/health")),
  config: async () =>
    parseApiResponse("ServerConfigDtoSchema",
      await getJson<ServerConfigDto>("/api/config")
    ),
  async updateConfig(body: UpdateConfigRequest): Promise<ServerConfigDto> {
    return parseApiResponse("ServerConfigDtoSchema",
      await sendJson<ServerConfigDto>("PATCH", "/api/config", body)
    );
  },
  /** Re-read and apply the config file (config-as-code). Returns the raw reload report. */
  reloadConfig: () =>
    sendJson<{ ok: boolean; restartRequired: string[] }>(
      "POST",
      "/api/admin/reload"
    ),
  // Outbound proxy. The password is write-only; reads never return it.
  outboundProxy: async () =>
    parseApiResponse("OutboundProxyConfigDtoSchema", await getJson<OutboundProxyConfigDto>("/api/admin/network/outbound-proxy")),
  async updateOutboundProxy(body: UpdateOutboundProxyConfigBody): Promise<OutboundProxyConfigDto> {
    return parseApiResponse("OutboundProxyConfigDtoSchema", await sendJson<OutboundProxyConfigDto>("PUT", "/api/admin/network/outbound-proxy", body));
  },
  async deleteOutboundProxy(): Promise<OutboundProxyConfigDto> {
    return parseApiResponse("OutboundProxyConfigDtoSchema", await sendJson<OutboundProxyConfigDto>("DELETE", "/api/admin/network/outbound-proxy"));
  },
  async testOutboundProxy(body: UpdateOutboundProxyConfigBody & { destination?: string }): Promise<OutboundProxyTestResultDto> {
    return parseApiResponse("OutboundProxyTestResultDtoSchema", await sendJson<OutboundProxyTestResultDto>("POST", "/api/admin/network/outbound-proxy/test", body));
  },
  // SMTP / email delivery. The password is write-only; reads never return it.
  smtpConfig: async () =>
    parseApiResponse("SmtpConfigDtoSchema", await getJson<SmtpConfigDto>("/api/admin/notifications/email")),
  async updateSmtpConfig(body: UpdateSmtpConfigBody): Promise<SmtpConfigDto> {
    return parseApiResponse("SmtpConfigDtoSchema", await sendJson<SmtpConfigDto>("PUT", "/api/admin/notifications/email", body));
  },
  async deleteSmtpConfig(): Promise<SmtpConfigDto> {
    return parseApiResponse("SmtpConfigDtoSchema", await sendJson<SmtpConfigDto>("DELETE", "/api/admin/notifications/email"));
  },
  async testSmtpConfig(to: string): Promise<{ ok: true }> {
    return sendJson<{ ok: true }>("POST", "/api/admin/notifications/email/test", { to });
  },
  queue: () => getJson<QueueStatsDto>("/api/queue"),
  metricsSummary: async () =>
    parseApiResponse("MetricsSummaryDtoSchema",
      await getJson<MetricsSummaryDto>("/api/metrics/summary")
    ),
  search: async (q: string, limit?: number) =>
    parseApiResponse("SearchResultDtoSchema",
      await getJson<SearchResultDto>(
        `/api/search?q=${encodeURIComponent(q)}${
          limit !== undefined ? `&limit=${limit}` : ""
        }`
      )
    ),
  runs: () => getJson<RunSummaryDto[]>("/api/runs"),
  run: async (id: string) =>
    parseApiResponse("RunDetailDtoSchema",
      await getJson<RunDetailDto>(`/api/runs/${encodeURIComponent(id)}`)
    ),
  projectRun: async (workspaceId: string, projectId: string, runNumber: string | number) =>
    parseApiResponse("RunDetailDtoSchema",
      await getJson<RunDetailDto>(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(String(runNumber))}`)
    ),
  compareRun: async (id: string, against?: string) =>
    parseApiResponse("RunComparisonDtoSchema",
      await getJson<RunComparisonDto>(
        `/api/runs/${encodeURIComponent(id)}/compare${
          against ? `?against=${encodeURIComponent(against)}` : ""
        }`
      )
    ),
  runEvents: async (id: string) =>
    parseApiResponse("RunEventsPageDtoSchema",
      await getJson<RunEventsPageDto>(
        `/api/runs/${encodeURIComponent(id)}/events`
      )
    ),
  projects: () => getJson<ProjectWithStatusDto[]>("/api/projects"),
  project: async (id: string) =>
    parseApiResponse("ProjectDetailDtoSchema",
      await getJson<ProjectDetailDto>(`/api/projects/${encodeURIComponent(id)}`)
    ),

  createProject: (body: CreateProjectRequest) =>
    sendJson<void>("POST", "/api/projects", body),
  updateProject: (id: string, body: CreateProjectRequest) =>
    sendJson<void>("PATCH", `/api/projects/${encodeURIComponent(id)}`, body),
  archiveProject: (id: string, archived: boolean) =>
    sendJson<void>("POST", `/api/projects/${encodeURIComponent(id)}/archive`, {
      archived,
    }),
  deleteProject: (id: string) =>
    sendJson<void>("DELETE", `/api/projects/${encodeURIComponent(id)}`),

  // Workspaces. Reads are membership-scoped server-side.
  workspaces: () => getJson<WorkspaceWithRoleDto[]>("/api/workspaces"),
  workspace: (id: string) =>
    getJson<WorkspaceWithRoleDto>(`/api/workspaces/${encodeURIComponent(id)}`),
  workspaceProjects: async (
    id: string,
    opts: {
      cursor?: string;
      limit?: number;
      query?: string;
      archived?: boolean;
    } = {}
  ) => {
    const params = new URLSearchParams();
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.query) params.set("query", opts.query);
    if (opts.archived !== undefined)
      params.set("archived", String(opts.archived));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("ProjectPageDtoSchema",
      await getJson<PageDto<ProjectWithStatusDto>>(
        `/api/workspaces/${encodeURIComponent(id)}/projects${suffix}`
      )
    );
  },
  workspaceProject: async (workspaceId: string, projectId: string) =>
    parseApiResponse("ProjectDetailDtoSchema",
      await getJson<ProjectDetailDto>(
        `/api/workspaces/${encodeURIComponent(
          workspaceId
        )}/projects/${encodeURIComponent(projectId)}`
      )
    ),
  projectBranches: async (workspaceId: string, projectId: string) =>
    parseApiResponse("ProjectBranchesDtoSchema",
      await getJson<ProjectBranchDto[]>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/branches`
      )
    ),
  projectRepoBranches: async (workspaceId: string, projectId: string) =>
    parseApiResponse("RepoBranchesDtoSchema",
      await getJson<RepoBranchesDto>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/repo-branches`
      )
    ),
  workspaceRuns: async (
    id: string,
    opts: {
      cursor?: string;
      limit?: number;
      projectId?: string;
      status?: string;
      branch?: string;
      changeNumber?: number;
      trigger?: string;
      from?: number;
      to?: number;
    } = {}
  ) => {
    const params = new URLSearchParams();
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.projectId) params.set("projectId", opts.projectId);
    if (opts.status) params.set("status", opts.status);
    if (opts.branch) params.set("branch", opts.branch);
    if (opts.changeNumber !== undefined) params.set("changeNumber", String(opts.changeNumber));
    if (opts.trigger) params.set("trigger", opts.trigger);
    if (opts.from !== undefined) params.set("from", String(opts.from));
    if (opts.to !== undefined) params.set("to", String(opts.to));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("RunPageDtoSchema",
      await getJson<PageDto<RunSummaryDto>>(
        `/api/workspaces/${encodeURIComponent(id)}/runs${suffix}`
      )
    );
  },
  workspaceRunSearch: (id: string, q: string, limit?: number) =>
    getJson<SearchResultDto>(
      `/api/workspaces/${encodeURIComponent(
        id
      )}/runs/search?q=${encodeURIComponent(q)}${
        limit !== undefined ? `&limit=${limit}` : ""
      }`
    ),
  workspaceMetrics: async (id: string) =>
    parseApiResponse("MetricsSummaryDtoSchema",
      await getJson<MetricsSummaryDto>(
        `/api/workspaces/${encodeURIComponent(id)}/metrics/summary`
      )
    ),
  createWorkspaceProject: (
    workspaceId: string,
    body: WorkspaceProjectRequest
  ) =>
    sendJson<ProjectWithStatusDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(workspaceId)}/projects`,
      body
    ),
  updateWorkspaceProject: (
    workspaceId: string,
    projectId: string,
    body: WorkspaceProjectRequest
  ) =>
    sendJson<void>(
      "PATCH",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}`,
      body
    ),
  archiveWorkspaceProject: (
    workspaceId: string,
    projectId: string,
    archived: boolean
  ) =>
    sendJson<void>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/archive`,
      { archived }
    ),
  deleteWorkspaceProject: (workspaceId: string, projectId: string) =>
    sendJson<void>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}`
    ),
  validateWorkspaceProject: (
    workspaceId: string,
    projectId: string
  ): Promise<{ runId: string; runNumber?: number | null }> =>
    sendJson<{ runId: string; runNumber?: number | null }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/validate`
    ),
  projectConfigVersions: (workspaceId: string, projectId: string) =>
    getJson<ProjectConfigVersionDto[]>(
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/config-versions`
    ),
  restoreProjectConfigVersion: (
    workspaceId: string,
    projectId: string,
    seq: number
  ) =>
    sendJson<void>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/config-versions/${seq}/restore`
    ),
  workspaceMembers: (id: string) =>
    getJson<WorkspaceMemberDto[]>(
      `/api/workspaces/${encodeURIComponent(id)}/members`
    ),

  // Source-control provider integrations.
  workspaceProviders: async (id: string) =>
    parseApiResponse("ProviderListDtoSchema",
      await getJson<ProviderDto[]>(
        `/api/workspaces/${encodeURIComponent(id)}/providers`
      )
    ),
  workspaceInstallations: async (id: string) =>
    parseApiResponse("ProviderInstallationListDtoSchema",
      await getJson<ProviderInstallationDto[]>(
        `/api/workspaces/${encodeURIComponent(id)}/provider-installations`
      )
    ),
  workspaceInstallation: async (id: string, installationId: string) =>
    parseApiResponse("ProviderInstallationDtoSchema",
      await getJson<ProviderInstallationDto>(
        `/api/workspaces/${encodeURIComponent(
          id
        )}/provider-installations/${encodeURIComponent(installationId)}`
      )
    ),
  installationRepositories: async (
    id: string,
    installationId: string,
    opts: { cursor?: string; limit?: number; query?: string } = {}
  ) => {
    const params = new URLSearchParams();
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.query) params.set("query", opts.query);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("ProviderRepositoryPageDtoSchema",
      await getJson<PageDto<ProviderRepositoryDto>>(
        `/api/workspaces/${encodeURIComponent(
          id
        )}/provider-installations/${encodeURIComponent(
          installationId
        )}/repositories${suffix}`
      )
    );
  },
  workspaceDeliveries: async (
    id: string,
    opts: { limit?: number; before?: number } = {}
  ) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.before !== undefined) params.set("before", String(opts.before));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("ProviderDeliveryListDtoSchema",
      await getJson<ProviderDeliveryDto[]>(
        `/api/workspaces/${encodeURIComponent(id)}/provider-deliveries${suffix}`
      )
    );
  },
  providerInstallUrl: (
    id: string,
    configId: string,
    onboard?: {
      autoScan?: boolean;
      pipelinePath?: string;
      branchFilter?: string;
    }
  ) =>
    sendJson<{ url: string }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(id)}/providers/${encodeURIComponent(
        configId
      )}/install-url`,
      onboard ?? {}
    ),
  rescanInstallation: (id: string, installationId: string) =>
    sendJson<{
      created: number;
      archived: number;
      skipped: number;
      warnings: string[];
    }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/provider-installations/${encodeURIComponent(installationId)}/rescan`
    ),
  async setInstallationScan(
    id: string,
    installationId: string,
    body: {
      autoScanEnabled: boolean;
      pipelinePath?: string;
      branchFilter?: string;
      discoverPullRequests?: boolean;
      syncMembers?: boolean;
    }
  ): Promise<ProviderInstallationDto> {
    return parseApiResponse("ProviderInstallationDtoSchema",
      await sendJson<ProviderInstallationDto>(
        "PUT",
        `/api/workspaces/${encodeURIComponent(
          id
        )}/provider-installations/${encodeURIComponent(installationId)}/scan`,
        body
      )
    );
  },
  syncInstallationMembers: (id: string, installationId: string) =>
    sendJson<{ mapped: number; unmatched: number; removed: number; warnings: string[] }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(id)}/provider-installations/${encodeURIComponent(installationId)}/sync-members`
    ),
  listAccountIdentities: () => getJson<ExternalIdentityDto[]>("/api/profile/identities"),
  listLinkableProviders: () => getJson<Array<{ configId: string; provider: string; displayName: string }>>("/api/profile/link-providers"),
  startAccountLink: (configId: string) => sendJson<{ url: string }>("POST", "/api/profile/account-link", { configId }),
  unlinkAccountIdentity: (configId: string) => sendJson<{ removed: boolean }>("DELETE", `/api/profile/identities/${encodeURIComponent(configId)}`),
  connectInstallation: (
    id: string,
    configId: string,
    body: {
      providerInstallationId: string;
      baseUrl?: string;
      autoScan?: boolean;
      pipelinePath?: string;
      branchFilter?: string;
    }
  ) =>
    sendJson<ProviderInstallationDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(id)}/providers/${encodeURIComponent(
        configId
      )}/install`,
      body
    ),
  syncInstallation: (id: string, installationId: string) =>
    sendJson<ProviderInstallationDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/provider-installations/${encodeURIComponent(installationId)}/sync`
    ),
  disconnectInstallation: (id: string, installationId: string) =>
    sendJson<void>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/provider-installations/${encodeURIComponent(installationId)}`
    ),
  retryDelivery: (id: string, deliveryId: string) =>
    sendJson<ProviderDeliveryDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/provider-deliveries/${encodeURIComponent(deliveryId)}/retry`
    ),
  replayDelivery: (id: string, deliveryId: string) =>
    sendJson<ProviderDeliveryDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/provider-deliveries/${encodeURIComponent(deliveryId)}/replay`
    ),
  // All repository links in a workspace (repo-first onboarding: linked vs. unlinked).
  workspaceRepositoryLinks: async (id: string) =>
    parseApiResponse("ProjectRepositoryLinkListDtoSchema",
      await getJson<ProjectRepositoryLinkDto[]>(
        `/api/workspaces/${encodeURIComponent(id)}/repository-links`
      )
    ),
  projectRepositoryLink: async (workspaceId: string, projectId: string) =>
    parseApiResponse("ProjectRepositoryLinkDtoSchema",
      await getJson<ProjectRepositoryLinkDto>(
        `/api/workspaces/${encodeURIComponent(
          workspaceId
        )}/projects/${encodeURIComponent(projectId)}/repository-link`
      )
    ),

  // Admin-managed source-control provider *apps*, settings:admin.
  sourceControlProviders: async () =>
    parseApiResponse("SourceControlProviderConfigListDtoSchema",
      await getJson<SourceControlProviderConfigDto[]>(
        "/api/admin/source-control/providers"
      )
    ),
  // multiple app configurations: create (provider in body, server mints the id) / update by id.
  async createSourceControlProvider(
    body: PutSourceControlProviderRequest
  ): Promise<SourceControlProviderConfigDto> {
    return parseApiResponse("SourceControlProviderConfigDtoSchema",
      await sendJson<SourceControlProviderConfigDto>(
        "POST",
        "/api/admin/source-control/providers",
        body
      )
    );
  },
  async updateSourceControlProvider(
    id: string,
    body: PutSourceControlProviderRequest
  ): Promise<SourceControlProviderConfigDto> {
    return parseApiResponse("SourceControlProviderConfigDtoSchema",
      await sendJson<SourceControlProviderConfigDto>(
        "PATCH",
        `/api/admin/source-control/providers/${encodeURIComponent(id)}`,
        body
      )
    );
  },
  deleteSourceControlProvider: (id: string) =>
    sendJson<void>(
      "DELETE",
      `/api/admin/source-control/providers/${encodeURIComponent(id)}`
    ),
  async testSourceControlProvider(id: string): Promise<SourceControlProviderTestDto> {
    return parseApiResponse("SourceControlProviderTestDtoSchema",
      await sendJson<SourceControlProviderTestDto>(
        "POST",
        `/api/admin/source-control/providers/${encodeURIComponent(id)}/test`
      )
    );
  },
  // Begin the redirect install from the admin shell; org accounts onboard their own workspace.
  connectSourceControlProvider: (id: string) =>
    sendJson<{ url: string }>(
      "POST",
      `/api/admin/source-control/providers/${encodeURIComponent(id)}/install-url`
    ),
  linkProjectRepository: (
    workspaceId: string,
    projectId: string,
    body: RepositoryLinkRequest
  ) =>
    sendJson<ProjectRepositoryLinkDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/repository-link`,
      body
    ),
  unlinkProjectRepository: (workspaceId: string, projectId: string) =>
    sendJson<void>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/repository-link`
    ),
  setProjectTriggers: (
    workspaceId: string,
    projectId: string,
    body: TriggerPolicyRequest
  ) =>
    sendJson<ProjectRepositoryLinkDto>(
      "PUT",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/repository-link/triggers`,
      body
    ),
  createWorkspace: (body: CreateWorkspaceRequest) =>
    sendJson<WorkspaceDto>("POST", "/api/workspaces", body),
  updateWorkspace: (id: string, body: UpdateWorkspaceRequest) =>
    sendJson<void>("PATCH", `/api/workspaces/${encodeURIComponent(id)}`, body),
  addWorkspaceMember: (id: string, body: WorkspaceMemberRequest) =>
    sendJson<void>(
      "POST",
      `/api/workspaces/${encodeURIComponent(id)}/members`,
      body
    ),
  setWorkspaceMemberRole: (id: string, userId: string, role: WorkspaceRole) =>
    sendJson<void>(
      "PATCH",
      `/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(
        userId
      )}`,
      { role }
    ),
  removeWorkspaceMember: (id: string, userId: string) =>
    sendJson<void>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(
        userId
      )}`
    ),
  workspaceUsage: (id: string) =>
    getJson<WorkspaceUsageDto>(
      `/api/workspaces/${encodeURIComponent(id)}/usage`
    ),
  workspaceAudit: (id: string, opts: { limit?: number; before?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.before !== undefined) params.set("before", String(opts.before));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return getJson<AuditEventDto[]>(
      `/api/workspaces/${encodeURIComponent(id)}/audit${suffix}`
    );
  },
  workspaceCredentials: (id: string) =>
    getJson<CredentialDto[]>(
      `/api/workspaces/${encodeURIComponent(id)}/credentials`
    ),
  createWorkspaceCredential: (id: string, body: Record<string, unknown>) =>
    sendJson<void>(
      "POST",
      `/api/workspaces/${encodeURIComponent(id)}/credentials`,
      body
    ),
  deleteWorkspaceCredential: (id: string, credentialId: string) =>
    sendJson<void>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(
        id
      )}/credentials/${encodeURIComponent(credentialId)}`
    ),

  // Admin user management. Token responses are shown once.
  users: async () =>
    parseApiResponse("UserListDtoSchema",
      await getJson<UserDto[]>("/api/admin/users")
    ),
  async createUser(body: CreateUserRequest): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>("POST", "/api/admin/users", body)
    );
  },
  /** Create a password-less, token-only service account (programmatic access).
   * A `workspaceScope` confines it to one workspace; omit it for a global account. */
  async createServiceAccount(body: CreateServiceAccountRequest): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>("POST", "/api/admin/service-accounts", body)
    );
  },
  /** Service accounts confined to one workspace (workspace-admin managed). */
  workspaceServiceAccounts: async (id: string) =>
    parseApiResponse("UserListDtoSchema",
      await getJson<UserDto[]>(`/api/workspaces/${encodeURIComponent(id)}/service-accounts`)
    ),
  async createWorkspaceServiceAccount(id: string, body: CreateServiceAccountRequest): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>("POST", `/api/workspaces/${encodeURIComponent(id)}/service-accounts`, body)
    );
  },
  async rotateWorkspaceServiceAccountToken(id: string, userId: string): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>("POST", `/api/workspaces/${encodeURIComponent(id)}/service-accounts/${encodeURIComponent(userId)}/token`)
    );
  },
  deleteWorkspaceServiceAccount: (id: string, userId: string) =>
    sendJson<void>("DELETE", `/api/workspaces/${encodeURIComponent(id)}/service-accounts/${encodeURIComponent(userId)}`),
  setUserRole: (id: string, role: Role) =>
    sendJson<void>("PATCH", `/api/admin/users/${encodeURIComponent(id)}`, {
      role,
    }),
  deleteUser: (id: string) =>
    sendJson<void>("DELETE", `/api/admin/users/${encodeURIComponent(id)}`),
  async rotateUserToken(id: string): Promise<UserTokenDto> {
    return parseApiResponse("UserTokenDtoSchema",
      await sendJson<UserTokenDto>(
        "POST",
        `/api/admin/users/${encodeURIComponent(id)}/token`
      )
    );
  },

  // Admin worker-identity management. Enrollment tokens are shown once.
  workerIdentities: async () =>
    parseApiResponse("WorkerIdentityListDtoSchema",
      await getJson<WorkerIdentityDto[]>("/api/admin/worker-identities")
    ),
  async createWorkerIdentity(
    body: CreateWorkerIdentityRequest
  ): Promise<WorkerIdentityTokenDto> {
    return parseApiResponse("WorkerIdentityTokenDtoSchema",
      await sendJson<WorkerIdentityTokenDto>(
        "POST",
        "/api/admin/worker-identities",
        body
      )
    );
  },
  updateWorkerIdentity: (name: string, body: UpdateWorkerIdentityRequest) =>
    sendJson<WorkerIdentityDto>(
      "PATCH",
      `/api/admin/worker-identities/${encodeURIComponent(name)}`,
      body
    ),
  deleteWorkerIdentity: (name: string) =>
    sendJson<void>(
      "DELETE",
      `/api/admin/worker-identities/${encodeURIComponent(name)}`
    ),
  async rotateWorkerIdentityToken(
    name: string
  ): Promise<WorkerIdentityTokenDto> {
    return parseApiResponse("WorkerIdentityTokenDtoSchema",
      await sendJson<WorkerIdentityTokenDto>(
        "POST",
        `/api/admin/worker-identities/${encodeURIComponent(name)}/token`
      )
    );
  },

  // Storage admin: run the retention GC now (settings:admin). Returns what it pruned.
  runGc: () =>
    sendJson<{ prunedRuns: number; freedBytes: number }>(
      "POST",
      "/api/admin/gc"
    ),

  triggerRun: (
    projectId: string
  ): Promise<RunQueuedDto | { runId: string; status: string }> =>
    sendJson<RunQueuedDto>(
      "POST",
      `/api/projects/${encodeURIComponent(projectId)}/run`
    ),
  triggerWorkspaceProject: (
    workspaceId: string,
    projectId: string,
    opts?: { branch?: string }
  ): Promise<RunQueuedDto | { runId: string; status: string }> =>
    sendJson<RunQueuedDto>(
      "POST",
      `/api/workspaces/${encodeURIComponent(
        workspaceId
      )}/projects/${encodeURIComponent(projectId)}/run`,
      opts?.branch ? { branch: opts.branch } : undefined
    ),
  cancelRun: (runId: string) =>
    sendJson<CancelResultDto>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/cancel`
    ),
  retryRun: (runId: string) =>
    sendJson<RunQueuedDto>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/retry`
    ),
  replayRun: (runId: string) =>
    sendJson<RunQueuedDto>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/replay`
    ),

  // Credential values are write-only; only metadata is ever returned.
  listCredentials: (projectId?: string) =>
    getJson<CredentialDto[]>(
      `/api/credentials${
        projectId !== undefined && projectId !== ""
          ? `?projectId=${encodeURIComponent(projectId)}`
          : ""
      }`
    ),
  credential: (id: string) =>
    getJson<CredentialDetailDto>(`/api/credentials/${encodeURIComponent(id)}`),

  createCredential: (body: unknown) =>
    sendJson<CredentialDto>("POST", "/api/credentials", body),
  rotateCredential: (id: string, body: unknown) =>
    sendJson<CredentialDto>(
      "POST",
      `/api/credentials/${encodeURIComponent(id)}/rotate`,
      body
    ),
  deleteCredential: (id: string) =>
    sendJson<void>("DELETE", `/api/credentials/${encodeURIComponent(id)}`),

  stageLog: async (runId: string, stageId: string, after = 0, limit?: number) =>
    parseApiResponse("StageLogChunkDtoSchema",
      await getJson<StageLogChunkDto>(
        `/api/runs/${encodeURIComponent(runId)}/stages/${encodeURIComponent(
          stageId
        )}/log?after=${after}${limit ? `&limit=${limit}` : ""}`
      )
    ),

  workers: async () =>
    parseApiResponse("WorkerListDtoSchema",
      await getJson<WorkerDto[]>("/api/workers")
    ),
  worker: async (id: string) =>
    parseApiResponse("WorkerDetailDtoSchema",
      await getJson<WorkerDetailDto>(`/api/workers/${encodeURIComponent(id)}`)
    ),
  audit: async (opts: { limit?: number; before?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.before !== undefined) params.set("before", String(opts.before));
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("AuditLogDtoSchema",
      await getJson<AuditEventDto[]>(`/api/audit${suffix}`)
    );
  },
  artifacts: async (runId: string) =>
    parseApiResponse("ArtifactListDtoSchema",
      await getJson<ArtifactDto[]>(
        `/api/runs/${encodeURIComponent(runId)}/artifacts`
      )
    ),
  tests: async (runId: string) =>
    parseApiResponse("TestResultsDtoSchema",
      await getJson<TestResultsDto>(
        `/api/runs/${encodeURIComponent(runId)}/tests`
      )
    ),
  storage: async () =>
    parseApiResponse("StorageUsageDtoSchema",
      await getJson<StorageUsageDto>("/api/storage")
    ),

  // In-app notification inbox.
  notifications: async (
    opts: { limit?: number; cursor?: string; unread?: boolean; category?: string; workspaceId?: string } = {}
  ) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.unread === true) params.set("unread", "true");
    if (opts.category) params.set("category", opts.category);
    if (opts.workspaceId) params.set("workspaceId", opts.workspaceId);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return parseApiResponse("NotificationPageDtoSchema",
      await getJson<NotificationPageDto>(`/api/me/notifications${suffix}`)
    );
  },
  unreadNotifications: async () =>
    parseApiResponse("UnreadCountDtoSchema",
      await getJson<UnreadCountDto>("/api/me/notifications/unread-count")
    ),
  patchNotification: (id: string, body: NotificationPatchRequest) =>
    sendJson<{ ok: true }>("PATCH", `/api/me/notifications/${encodeURIComponent(id)}`, body),
  markNotificationsRead: (ids?: string[]) =>
    sendJson<{ updated: number }>("POST", "/api/me/notifications/mark-read", ids ? { ids } : {}),
  notificationPreferences: async () =>
    parseApiResponse("NotificationPreferencesDtoSchema",
      await getJson<NotificationPreferencesDto>("/api/me/notification-preferences")
    ),
  putNotificationPreferences: (body: PutNotificationPreferencesRequest) =>
    sendJson<NotificationPreferencesDto>("PUT", "/api/me/notification-preferences", body),
  putNotificationDigestSettings: (body: { timezone?: string | null; digestHour?: number | null }) =>
    sendJson<{ ok: true }>("PUT", "/api/me/notification-digest-settings", body),
  sendNotificationEmailVerification: () =>
    sendJson<{ ok: true }>("POST", "/api/me/notification-email/verify", {}),
  confirmNotificationEmailVerification: (code: string) =>
    sendJson<{ ok: true }>("POST", "/api/me/notification-email/verify/confirm", { code }),
  notificationSubscriptions: async () =>
    parseApiResponse("NotificationSubscriptionListDtoSchema",
      await getJson<NotificationSubscriptionDto[]>("/api/me/notification-subscriptions")
    ),
  createNotificationSubscription: (body: CreateNotificationSubscriptionRequest) =>
    sendJson<NotificationSubscriptionDto>("POST", "/api/me/notification-subscriptions", body),
  deleteNotificationSubscription: (id: string) =>
    sendJson<void>("DELETE", `/api/me/notification-subscriptions/${encodeURIComponent(id)}`),
  workspaceNotificationDefaults: async (id: string) =>
    parseApiResponse("NotificationPreferencesDtoSchema",
      await getJson<NotificationPreferencesDto>(`/api/workspaces/${encodeURIComponent(id)}/notification-defaults`)
    ),
  putWorkspaceNotificationDefaults: (id: string, body: PutNotificationPreferencesRequest) =>
    sendJson<NotificationPreferencesDto>("PUT", `/api/workspaces/${encodeURIComponent(id)}/notification-defaults`, body),

  // Workspace notification channels. The webhook URL is
  // write-only — never returned by any read.
  workspaceNotificationChannels: (id: string) =>
    getJson<NotificationChannelDto[]>(`/api/workspaces/${encodeURIComponent(id)}/notification-channels`),
  createWorkspaceNotificationChannel: (id: string, body: NotificationChannelWriteBody) =>
    sendJson<NotificationChannelDto>("POST", `/api/workspaces/${encodeURIComponent(id)}/notification-channels`, body),
  updateWorkspaceNotificationChannel: (id: string, channelId: string, body: NotificationChannelWriteBody) =>
    sendJson<NotificationChannelDto>("PATCH", `/api/workspaces/${encodeURIComponent(id)}/notification-channels/${encodeURIComponent(channelId)}`, body),
  deleteWorkspaceNotificationChannel: (id: string, channelId: string) =>
    sendJson<{ ok: true }>("DELETE", `/api/workspaces/${encodeURIComponent(id)}/notification-channels/${encodeURIComponent(channelId)}`),
  testWorkspaceNotificationChannel: (id: string, channelId: string) =>
    sendJson<{ ok: true }>("POST", `/api/workspaces/${encodeURIComponent(id)}/notification-channels/${encodeURIComponent(channelId)}/test`),

  drainWorker: (id: string, draining: boolean) =>
    sendJson<void>("POST", `/api/workers/${encodeURIComponent(id)}/drain`, {
      draining,
    }),
  removeWorker: (id: string) =>
    sendJson<void>("DELETE", `/api/workers/${encodeURIComponent(id)}`),

  // Instance-wide announcement banners. `active` is readable by any signed-in
  // user (feeds the banner); the rest require settings:admin server-side.
  activeAnnouncements: async (): Promise<AnnouncementDto[]> =>
    parseApiResponse("AnnouncementListDtoSchema", await getJson<AnnouncementDto[]>("/api/announcements/active")),
  announcements: async (): Promise<AnnouncementDto[]> =>
    parseApiResponse("AnnouncementListDtoSchema", await getJson<AnnouncementDto[]>("/api/announcements")),
  createAnnouncement: async (body: AnnouncementWriteBody): Promise<AnnouncementDto> =>
    parseApiResponse("AnnouncementDtoSchema", await sendJson<AnnouncementDto>("POST", "/api/announcements", body)),
  updateAnnouncement: async (id: string, body: AnnouncementWriteBody): Promise<AnnouncementDto> =>
    parseApiResponse("AnnouncementDtoSchema", await sendJson<AnnouncementDto>("PATCH", `/api/announcements/${encodeURIComponent(id)}`, body)),
  deleteAnnouncement: (id: string) =>
    sendJson<{ deleted: boolean }>("DELETE", `/api/announcements/${encodeURIComponent(id)}`),
};

/** Create/update body for an announcement (server applies defaults on create). */
export interface AnnouncementWriteBody {
  title?: string | null;
  body?: string;
  level?: "info" | "warning" | "critical";
  enabled?: boolean;
  dismissible?: boolean;
  priority?: number;
  targetRoles?: ("admin" | "member" | "viewer")[];
  startsAt?: number | null;
  endsAt?: number | null;
}

/** URL of the whole-run log download (a plain <a href> works — reads are open). */
export function logsDownloadUrl(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/logs/download`;
}

/** URL to download one collected artifact by name. */
export function artifactDownloadUrl(runId: string, name: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/${name
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

/** URL to download a run's artifacts (optionally under a path prefix) as a tar.gz. */
export function artifactsArchiveUrl(runId: string, prefix?: string): string {
  const base = `/api/runs/${encodeURIComponent(runId)}/artifacts.tgz`;
  return prefix ? `${base}?prefix=${encodeURIComponent(prefix)}` : base;
}

/** Page a stage's full log via the byte-offset endpoint until eof, so the client
 * pulls a large log on demand instead of receiving it inline with run detail. */
export async function fetchFullStageLog(
  runId: string,
  stageId: string
): Promise<string> {
  let out = "";
  let after = 0;
  // Bounded by the log's size; each call advances `after` to `nextOffset`.
  for (;;) {
    const chunk = await api.stageLog(runId, stageId, after);
    out += chunk.content;
    if (chunk.eof || chunk.content.length === 0) return out;
    after = chunk.nextOffset;
  }
}

/** Open a live event stream for a run. Returns an EventSource-like cleanup. */
export function openRunEvents(
  runId: string,
  onEvent: (page: RunEventsPageDto["events"][number]) => void,
  onDone: () => void
): () => void {
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
  // Server frames are typed (event: <ExecEvent type>); listen for the ones we
  // render. A named frame only reaches a matching listener, so omitting one here
  // makes its handler unreachable — `run.error` was missing, which is why a run
  // that failed before its first stage streamed nothing at all.
  const types = [
    "run.started",
    "stage.started",
    "stage.finished",
    "stage.skipped",
    "step.output",
    "run.finished",
    "run.error",
  ];
  const handler = (e: MessageEvent): void => {
    try {
      onEvent(JSON.parse(e.data) as RunEventsPageDto["events"][number]);
    } catch {
      /* ignore malformed frame */
    }
  };
  for (const t of types) es.addEventListener(t, handler as EventListener);
  es.addEventListener("done", () => {
    es.close();
    onDone();
  });
  // The browser carries the HttpOnly session cookie on this same-origin stream.
  // If auth fails (e.g. signed out), the
  // browser fails the connection without retrying (readyState CLOSED); fall back
  // to the static run view rather than spin. A transient drop leaves it
  // CONNECTING, so native reconnect still applies.
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) onDone();
  };
  return () => es.close();
}
