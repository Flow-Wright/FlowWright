import { describe, it, expect } from "vitest";
import type { z } from "zod";
import {
  CONTRACT_VERSION,
  WORKER_PROTOCOL_VERSION,
  isWorkerProtocolCompatible,
  CreateProjectRequestSchema,
  WorkspaceProjectRequestSchema,
  parseCreateProjectRequest,
  parseRunTriggerRequest,
  parseRunUploadRequest,
  ArtifactDtoSchema,
  AuditEventDtoSchema,
  GcReportDtoSchema,
  HealthDtoSchema,
  MeDtoSchema,
  MetricsDtoSchema,
  ServerConfigDtoSchema,
  type ServerConfigDto,
  UserDtoSchema,
  UserTokenDtoSchema,
  type UserDto,
  type UserTokenDto,
  parseCreateUserRequest,
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  permissionsForRole,
  StorageUsageDtoSchema,
  ProjectDetailDtoSchema,
  RunComparisonDtoSchema,
  RunDetailDtoSchema,
  RunEventsPageDtoSchema,
  StageLogChunkDtoSchema,
  TestResultsDtoSchema,
  WorkerDtoSchema,
  MetricsSummaryDtoSchema,
  WorkspaceWithRoleDtoSchema,
  SearchResultDtoSchema,
  type AuditEventDto,
  type CreateProjectRequest,
  type MeDto,
  type MetricsSummaryDto,
  type ProjectDetailDto,
  type RunDetailDto,
  type RunEventsPageDto,
  type SearchResultDto,
  type WorkerDto,
} from "../src/index.js";

describe("contract version", () => {
  it("is stable and major-versioned", () => {
    expect(CONTRACT_VERSION).toBe("v1");
  });
});

describe("worker protocol", () => {
  it("is an integer and compatible only with an exact match", () => {
    expect(Number.isInteger(WORKER_PROTOCOL_VERSION)).toBe(true);
    expect(isWorkerProtocolCompatible(WORKER_PROTOCOL_VERSION)).toBe(true);
    expect(isWorkerProtocolCompatible(WORKER_PROTOCOL_VERSION + 1)).toBe(false);
    expect(isWorkerProtocolCompatible(1, 1)).toBe(true);
    expect(isWorkerProtocolCompatible(1, 2)).toBe(false);
  });
});

describe("parseCreateProjectRequest", () => {
  it("accepts a minimal body and drops unknown fields", () => {
    const r = parseCreateProjectRequest({ name: "app", repo: "https://x/y.git", nope: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ name: "app", repo: "https://x/y.git" });
  });

  it("carries optional string fields through", () => {
    const r = parseCreateProjectRequest({ name: "a", repo: "r", branch: "main", schedule: "*/5 * * * *" });
    expect(r.ok && r.value).toMatchObject({ branch: "main", schedule: "*/5 * * * *" });
  });

  it("rejects missing or non-string required fields", () => {
    expect(parseCreateProjectRequest({ repo: "r" }).ok).toBe(false);
    expect(parseCreateProjectRequest({ name: "", repo: "r" }).ok).toBe(false);
    expect(parseCreateProjectRequest({ name: "a" }).ok).toBe(false);
    const bad = parseCreateProjectRequest({ name: "a", repo: "r", branch: 5 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.error).toMatch(/branch must be a string/);
  });

  it("rejects non-objects", () => {
    expect(parseCreateProjectRequest(null).ok).toBe(false);
    expect(parseCreateProjectRequest("x").ok).toBe(false);
  });
});

describe("parseCreateUserRequest", () => {
  it("requires a valid name and an optional role", () => {
    expect(parseCreateUserRequest({ name: "dave" }).ok).toBe(true);
    expect(parseCreateUserRequest({ name: "dave", role: "admin" }).ok).toBe(true);
    expect(parseCreateUserRequest({ name: "" }).ok).toBe(false);
    expect(parseCreateUserRequest({ name: "dave", role: "root" }).ok).toBe(false);
    expect(parseCreateUserRequest({}).ok).toBe(false);
  });
});

describe("parseRunUploadRequest", () => {
  it("requires a plan object", () => {
    expect(parseRunUploadRequest({ plan: { version: 1, name: "p", stages: [] } }).ok).toBe(true);
    expect(parseRunUploadRequest({}).ok).toBe(false);
    expect(parseRunUploadRequest({ plan: "x" }).ok).toBe(false);
  });
});

describe("parseRunTriggerRequest", () => {
  it("accepts a missing/empty body or blank branch (server uses the default)", () => {
    expect(parseRunTriggerRequest(undefined)).toMatchObject({ ok: true, value: {} });
    expect(parseRunTriggerRequest({})).toMatchObject({ ok: true, value: {} });
    expect(parseRunTriggerRequest({ branch: "  " })).toMatchObject({ ok: true, value: {} });
  });
  it("accepts safe branch names, including nested ones", () => {
    expect(parseRunTriggerRequest({ branch: "main" })).toMatchObject({ ok: true, value: { branch: "main" } });
    expect(parseRunTriggerRequest({ branch: "dependabot/npm_and_yarn/production-dependencies-d66f85db67" }).ok).toBe(true);
  });
  it("rejects unsafe branch names (arg injection, whitespace, traversal, over-length)", () => {
    expect(parseRunTriggerRequest({ branch: "-x" }).ok).toBe(false);
    expect(parseRunTriggerRequest({ branch: "a b" }).ok).toBe(false);
    expect(parseRunTriggerRequest({ branch: "a..b" }).ok).toBe(false);
    expect(parseRunTriggerRequest({ branch: "x".repeat(256) }).ok).toBe(false);
    expect(parseRunTriggerRequest({ branch: 5 }).ok).toBe(false);
  });
});

describe("zod request schemas", () => {
  it("exports schemas for shared client/server validation", () => {
    expect(CreateProjectRequestSchema.parse({ name: "a", repo: "r", ignored: true })).toEqual({ name: "a", repo: "r" });
  });

  it("pins workspace-qualified project ownership to the URL", () => {
    expect(WorkspaceProjectRequestSchema.safeParse({ name: "a", repo: "r" }).success).toBe(true);
    expect(WorkspaceProjectRequestSchema.safeParse({ name: "a", repo: "r", workspaceId: "ws-b" }).success).toBe(false);
  });
});

describe("permission matrix", () => {
  it("makes admin the full set and keeps roles as supersets", () => {
    expect(ROLE_PERMISSIONS.admin).toEqual(ALL_PERMISSIONS);
    // viewer ⊆ member ⊆ admin
    expect(permissionsForRole("viewer").every((p) => permissionsForRole("member").includes(p))).toBe(true);
    expect(permissionsForRole("member").every((p) => permissionsForRole("admin").includes(p))).toBe(true);
  });

  it("scopes write capabilities to the expected roles", () => {
    expect(permissionsForRole("viewer")).not.toContain("run:trigger");
    expect(permissionsForRole("member")).toContain("run:trigger");
    expect(permissionsForRole("member")).not.toContain("project:create");
    expect(permissionsForRole("admin")).toContain("users:admin");
  });
});

describe("dto shapes (compile-time conformance)", () => {
  it("constructs representative DTOs", () => {
    const me: MeDto = { authenticated: true, open: false, role: "member", permissions: ["run:read", "run:trigger"], id: "u1", name: "bob" };
    const page: RunEventsPageDto = {
      events: [{ runId: "r1", sequence: 1, type: "run.started", emittedAt: 1, workerId: null, payload: {} }],
      cursor: 1,
      status: "running",
      done: false,
    };
    const req: CreateProjectRequest = { name: "a", repo: "r" };
    expect([me.role, page.cursor, req.name]).toEqual(["member", 1, "a"]);
  });
});

describe("response schemas", () => {
  // Compile-time guard: every wire DTO must be assignable to what its schema
  // infers. If the server adds a field to a DTO interface but not to the schema
  // (or vice-versa with a type mismatch), this stops type-checking — the schema
  // and the interface cannot silently drift apart.
  it("stay in lock-step with the DTO interfaces", () => {
    const me = { authenticated: true, open: true, role: "admin", permissions: [] } satisfies MeDto;
    const _meOk: z.infer<typeof MeDtoSchema> = me;
    const _runOk: z.infer<typeof RunDetailDtoSchema> = {} as RunDetailDto;
    const _eventsOk: z.infer<typeof RunEventsPageDtoSchema> = {} as RunEventsPageDto;
    const _projectOk: z.infer<typeof ProjectDetailDtoSchema> = {} as ProjectDetailDto;
    const _workerOk: z.infer<typeof WorkerDtoSchema> = {} as WorkerDto;
    const _auditOk: z.infer<typeof AuditEventDtoSchema> = {} as AuditEventDto;
    const _configOk: z.infer<typeof ServerConfigDtoSchema> = {} as ServerConfigDto;
    const _userOk: z.infer<typeof UserDtoSchema> = {} as UserDto;
    const _tokenOk: z.infer<typeof UserTokenDtoSchema> = {} as UserTokenDto;
    const _summaryOk: z.infer<typeof MetricsSummaryDtoSchema> = {} as MetricsSummaryDto;
    const _searchOk: z.infer<typeof SearchResultDtoSchema> = {} as SearchResultDto;
    expect([_meOk.role, _runOk, _eventsOk, _projectOk, _workerOk, _auditOk, _configOk, _userOk, _tokenOk, _summaryOk, _searchOk]).toBeDefined();
  });

  it("accept representative server responses", () => {
    expect(MeDtoSchema.parse({ authenticated: true, open: false, role: "viewer", permissions: ["run:read"] }).role).toBe("viewer");
    expect(
      WorkerDtoSchema.parse({
        id: "w1", host: "h", pid: 1, concurrency: 2, active: 0, labels: ["linux"],
        version: "0.1.0", protocol: 1, startedAt: 1, lastSeen: 2, status: "online",
        identity: null, trusted: false, trustedLabels: [],
      }).status,
    ).toBe("online");
    expect(
      AuditEventDtoSchema.parse({ seq: 1, at: 1, actor: "anonymous", action: "project.create", target: "p1", workspaceId: "ws-a", details: { name: "x" } }).action,
    ).toBe("project.create");
    expect(WorkspaceWithRoleDtoSchema.parse({
      id: "ws-a", slug: "team-a", name: "Team A", createdAt: 1, archived: false,
      maxConcurrency: null, retentionDays: null, allowedLabels: null, artifactQuotaBytes: null,
      role: "workspace_viewer",
      capabilities: { read: true, createProject: false, updateProject: false, deleteProject: false, triggerRun: false, cancelRun: false, retryRun: false, manageCredentials: false, manageMembers: false, manageSettings: false, archiveWorkspace: false, readActivity: true, manageIntegrations: false },
    }).capabilities.createProject).toBe(false);
    expect(
      StageLogChunkDtoSchema.parse({ stageId: "build", offset: 0, content: "x", nextOffset: 1, size: 1, eof: true }).eof,
    ).toBe(true);
    expect(
      RunComparisonDtoSchema.parse({
        base: { id: "b", pipeline: "p", status: "success", startedAt: 0, finishedAt: 1, durationMs: 1, exitCode: 0, gitBranch: null, gitSha: null, projectId: "p1", workspaceId: "ws-default", triggeredBy: null, workerId: null },
        target: { id: "t", pipeline: "p", status: "failed", startedAt: 2, finishedAt: 3, durationMs: 1, exitCode: 1, gitBranch: null, gitSha: null, projectId: "p1", workspaceId: "ws-default", triggeredBy: null, workerId: null },
        durationDeltaMs: 0,
        stages: [{ stageId: "s", name: "s", change: "status-changed", baseStatus: "success", baseDurationMs: 1, targetStatus: "failed", targetDurationMs: 1, durationDeltaMs: 0 }],
      }).stages[0]!.change,
    ).toBe("status-changed");
    expect(
      MetricsDtoSchema.parse({ queue: { queued: 1, running: 0, concurrency: 2 }, workers: { total: 1, online: 1, stale: 0, draining: 0, incompatible: 0 } }).workers.total,
    ).toBe(1);
    expect(
      HealthDtoSchema.parse({ status: "ok", uptimeMs: 5, schemaVersion: 1, serverProtocol: 1, checks: { store: "ok" } }).status,
    ).toBe("ok");
    expect(HealthDtoSchema.safeParse({ status: "bad", uptimeMs: 1, schemaVersion: 1, checks: { store: "ok" } }).success).toBe(false);
    expect(
      ArtifactDtoSchema.parse({ runId: "r", stageId: "s", name: "dist/a.js", sizeBytes: 9, sha256: "ab", createdAt: 1 }).name,
    ).toBe("dist/a.js");
    expect(StorageUsageDtoSchema.parse({ artifacts: { count: 2, bytes: 100 }, cache: { entries: 1, bytes: 50 }, quota: 1000 }).quota).toBe(1000);
    expect(GcReportDtoSchema.parse({ prunedRuns: 2, freedBytes: 50, runIds: ["a", "b"] }).prunedRuns).toBe(2);
    expect(
      TestResultsDtoSchema.parse({
        suites: [{ name: "u", stageId: "test", artifact: "j.xml", tests: 1, failures: 0, errors: 0, skipped: 0, timeMs: 5, cases: [{ name: "t", classname: null, status: "passed", timeMs: 5, message: null }] }],
        totals: { tests: 1, failures: 0, errors: 0, skipped: 0, timeMs: 5 },
      }).suites[0]!.stageId,
    ).toBe("test");
  });

  it("reject drifted or malformed responses", () => {
    expect(MeDtoSchema.safeParse({ authenticated: true, open: false, role: "superuser" }).success).toBe(false);
    expect(WorkerDtoSchema.safeParse({ id: "w", host: "h", pid: "nope", concurrency: 1, active: 0, labels: [], version: "v", protocol: 1, startedAt: 1, lastSeen: 2, status: "online" }).success).toBe(false);
    expect(WorkerDtoSchema.safeParse({ id: "w", host: "h", pid: 1, concurrency: 1, active: 0, labels: [], version: "v", protocol: 1, startedAt: 1, lastSeen: 2, status: "ghost" }).success).toBe(false);
    expect(RunDetailDtoSchema.safeParse({ run: {}, stages: [], logs: {}, replayable: true, queuePosition: null }).success).toBe(false);
  });
});
