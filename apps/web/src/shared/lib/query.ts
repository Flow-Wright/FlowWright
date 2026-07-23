import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { CreateProjectRequest, PutSourceControlProviderRequest, RepositoryLinkRequest, TriggerPolicyRequest, WorkspaceProjectRequest } from "@flowwright/api-contract";
import { api, apiErrorMessage, ApiRequestError } from "./api";
import { useNotificationStore } from "./notifications";
import { useStepUp } from "../ui/StepUpDialog";
import { fmtBytes } from "./util";

export const queryKeys = {
  artifacts: (id: string) => ["run", id, "artifacts"] as const,
  tests: (id: string) => ["run", id, "tests"] as const,
  audit: ["audit"] as const,
  compare: (id: string, against?: string) => ["run", id, "compare", against ?? "auto"] as const,
  me: ["me"] as const,
  authOptions: ["auth", "options"] as const,
  config: ["config"] as const,
  outboundProxy: ["admin", "network", "outbound-proxy"] as const,
  smtpConfig: ["admin", "notifications", "email"] as const,
  activeAnnouncements: ["announcements", "active"] as const,
  announcements: ["announcements", "all"] as const,
  health: ["health"] as const,
  metricsSummary: ["metrics", "summary"] as const,
  storage: ["storage"] as const,
  project: (id: string) => ["project", id] as const,
  projects: ["projects"] as const,
  workspaces: ["workspaces"] as const,
  workspaceMembers: (id: string) => ["workspace", id, "members"] as const,
  workspaceServiceAccounts: (id: string) => ["workspace", id, "service-accounts"] as const,
  workspaceCredentials: (id: string) => ["workspace", id, "credentials"] as const,
  workspaceUsage: (id: string) => ["workspace", id, "usage"] as const,
  workspaceAudit: (id: string) => ["workspace", id, "audit"] as const,
  workspaceDetail: (id: string) => ["workspace", id, "detail"] as const,
  workspaceProjects: (id: string) => ["workspace", id, "projects"] as const,
  workspaceProject: (id: string, projectId: string) => ["workspace", id, "project", projectId] as const,
  projectConfigVersions: (id: string, projectId: string) => ["workspace", id, "project", projectId, "config-versions"] as const,
  workspaceRuns: (id: string) => ["workspace", id, "runs"] as const,
  workspaceProviders: (id: string) => ["workspace", id, "providers"] as const,
  workspaceInstallations: (id: string) => ["workspace", id, "installations"] as const,
  workspaceInstallation: (id: string, installationId: string) => ["workspace", id, "installation", installationId] as const,
  installationRepositories: (id: string, installationId: string) => ["workspace", id, "installation", installationId, "repositories"] as const,
  workspaceRepositoryLinks: (id: string) => ["workspace", id, "repository-links"] as const,
  workspaceDeliveries: (id: string) => ["workspace", id, "deliveries"] as const,
  projectRepositoryLink: (id: string, projectId: string) => ["workspace", id, "project", projectId, "repository-link"] as const,
  sourceControlProviders: ["admin", "source-control", "providers"] as const,
  queue: ["queue"] as const,
  run: (id: string) => ["run", id] as const,
  projectRun: (workspaceId: string, projectId: string, runNumber: string) => ["projectRun", workspaceId, projectId, runNumber] as const,
  runEvents: (id: string) => ["run", id, "events"] as const,
  runs: ["runs"] as const,
  credentials: (projectId?: string) => ["credentials", projectId ?? "all"] as const,
  credential: (id: string) => ["credential", id] as const,
  workers: ["workers"] as const,
  worker: (id: string) => ["worker", id] as const,
  users: ["admin", "users"] as const,
  workerIdentities: ["admin", "worker-identities"] as const,
  mfa: ["profile", "mfa"] as const,
  inbox: ["inbox"] as const,
  inboxUnread: ["inbox", "unread"] as const,
  notificationPreferences: ["profile", "notification-preferences"] as const,
  notificationSubscriptions: ["profile", "notification-subscriptions"] as const,
  workspaceNotificationDefaults: (id: string) => ["workspace", id, "notification-defaults"] as const,
  workspaceNotificationChannels: (id: string) => ["workspace", id, "notification-channels"] as const,
};

interface QueryOptions {
  enabled?: boolean;
  refetchInterval?: number | false;
}

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
export const adaptivePollingInterval = (active: boolean): number => active ? 4000 : 30000;
const runIsActive = (run: { status?: string } | null | undefined): boolean => ACTIVE_RUN_STATUSES.has(run?.status ?? "");

function invalidateAudit(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.audit });
}

function invalidateProject(queryClient: QueryClient, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.project(projectId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
}

function invalidateRuns(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.runs });
  void queryClient.invalidateQueries({ queryKey: queryKeys.queue });
}

function actionErrorMessage(action: string, error: unknown): string {
  return `${action}: ${apiErrorMessage(error)}`;
}

export function useProjectsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: api.projects,
    enabled,
    refetchInterval: (query) => adaptivePollingInterval((query.state.data ?? []).some((project) => runIsActive(project.lastRun))),
    staleTime: 30000,
    retry: false,
  });
}

export function useMeQuery() {
  return useQuery({
    queryKey: queryKeys.me,
    queryFn: api.me,
    retry: false,
    refetchInterval: 300000,
    staleTime: 60000,
    refetchOnWindowFocus: true,
  });
}

// --- Workspaces ---

export function useWorkspacesQuery() {
  return useQuery({ queryKey: queryKeys.workspaces, queryFn: api.workspaces, retry: false });
}

export function useWorkspaceMembersQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceMembers(id), queryFn: () => api.workspaceMembers(id), enabled, retry: false });
}

export function useWorkspaceProjectsQuery(id: string, opts: { query?: string; archived?: boolean } = {}, enabled = true) {
  const query = opts.query?.trim() ?? "";
  const archived = opts.archived ?? false;
  return useQuery({
    queryKey: [...queryKeys.workspaceProjects(id), query, archived] as const,
    queryFn: () => api.workspaceProjects(id, { query, archived }),
    enabled: enabled && id !== "",
    retry: false,
    staleTime: 30000,
    refetchInterval: (result) => adaptivePollingInterval((result.state.data?.items ?? []).some((project) => runIsActive(project.lastRun))),
  });
}

export function useWorkspaceProjectQuery(workspaceId: string, projectId: string) {
  return useQuery({ queryKey: queryKeys.workspaceProject(workspaceId, projectId), queryFn: () => api.workspaceProject(workspaceId, projectId), retry: false, staleTime: 30000, refetchInterval: 30000 });
}

export function useProjectBranchesQuery(workspaceId: string, projectId: string) {
  return useQuery({
    queryKey: [...queryKeys.workspaceProject(workspaceId, projectId), "branches"] as const,
    queryFn: () => api.projectBranches(workspaceId, projectId),
    enabled: workspaceId !== "" && projectId !== "",
    retry: false,
    staleTime: 15000,
    refetchInterval: (result) => adaptivePollingInterval((result.state.data ?? []).some((b) => runIsActive(b.lastRun))),
  });
}

export function useProjectRepoBranchesQuery(workspaceId: string, projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...queryKeys.workspaceProject(workspaceId, projectId), "repo-branches"] as const,
    queryFn: () => api.projectRepoBranches(workspaceId, projectId),
    enabled: enabled && workspaceId !== "" && projectId !== "",
    retry: false,
    staleTime: 60000,
  });
}

export type WorkspaceRunFilters = { cursor?: string; limit?: number; projectId?: string; status?: string; branch?: string; changeNumber?: number; trigger?: string; from?: number; to?: number };
export function useWorkspaceRunsQuery(id: string, filters: WorkspaceRunFilters = {}) {
  const normalized = [filters.cursor ?? "", filters.limit ?? 0, filters.projectId ?? "", filters.status ?? "", filters.branch ?? "", filters.changeNumber ?? 0, filters.trigger ?? "", filters.from ?? 0, filters.to ?? 0] as const;
  return useQuery({ queryKey: [...queryKeys.workspaceRuns(id), ...normalized] as const, queryFn: () => api.workspaceRuns(id, filters), retry: false, staleTime: 4000, refetchInterval: (query) => adaptivePollingInterval((query.state.data?.items ?? []).some(runIsActive)) });
}

export function useWorkspaceRunSearchQuery(id: string, q: string) {
  return useQuery({ queryKey: ["workspace", id, "run-search", q] as const, queryFn: () => api.workspaceRunSearch(id, q, 8), enabled: id !== "" && q.trim().length > 0, retry: false });
}

export function useWorkspaceMetricsQuery(id: string) {
  return useQuery({ queryKey: ["workspace", id, "metrics"] as const, queryFn: () => api.workspaceMetrics(id), retry: false, staleTime: 30000, refetchInterval: 30000 });
}

export function useCreateWorkspaceMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.createWorkspace,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create workspace", error)),
  });
}

export function useUpdateWorkspaceMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: import("@flowwright/api-contract").UpdateWorkspaceRequest }) => api.updateWorkspace(id, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not update workspace", error)),
  });
}

export function useAddWorkspaceMemberMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").WorkspaceMemberRequest) => api.addWorkspaceMember(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceMembers(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not add member", error)),
  });
}

export function useSetWorkspaceMemberRoleMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: import("@flowwright/api-contract").WorkspaceRole }) => api.setWorkspaceMemberRole(workspaceId, userId, role),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceMembers(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not change member role", error)),
  });
}

export function useRemoveWorkspaceMemberMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (userId: string) => api.removeWorkspaceMember(workspaceId, userId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceMembers(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not remove member", error)),
  });
}

export function useWorkspaceServiceAccountsQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceServiceAccounts(id), queryFn: () => api.workspaceServiceAccounts(id), enabled, retry: false });
}

export function useCreateWorkspaceServiceAccountMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").CreateServiceAccountRequest) => api.createWorkspaceServiceAccount(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceServiceAccounts(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create service account", error)),
  });
}

export function useRotateWorkspaceServiceAccountTokenMutation(workspaceId: string) {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (userId: string) => api.rotateWorkspaceServiceAccountToken(workspaceId, userId),
    onError: (error) => notify("error", actionErrorMessage("Could not rotate token", error)),
  });
}

export function useDeleteWorkspaceServiceAccountMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (userId: string) => api.deleteWorkspaceServiceAccount(workspaceId, userId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceServiceAccounts(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete service account", error)),
  });
}

export function useWorkspaceCredentialsQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceCredentials(id), queryFn: () => api.workspaceCredentials(id), enabled, retry: false });
}

export function useWorkspaceUsageQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceUsage(id), queryFn: () => api.workspaceUsage(id), enabled, retry: false });
}

export function useWorkspaceQuery(id: string) {
  return useQuery({ queryKey: queryKeys.workspaceDetail(id), queryFn: () => api.workspace(id), retry: false });
}

export function useWorkspaceAuditQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceAudit(id), queryFn: () => api.workspaceAudit(id), enabled, retry: false, refetchInterval: 15000, staleTime: 15000 });
}

export function useCreateWorkspaceCredentialMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => api.createWorkspaceCredential(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceCredentials(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create credential", error)),
  });
}

export function useDeleteWorkspaceCredentialMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (credentialId: string) => api.deleteWorkspaceCredential(workspaceId, credentialId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceCredentials(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete credential", error)),
  });
}

// Source-control provider integrations.
export function useWorkspaceInstallationsQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceInstallations(id), queryFn: () => api.workspaceInstallations(id), enabled, retry: false });
}

export function useWorkspaceProvidersQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceProviders(id), queryFn: () => api.workspaceProviders(id), enabled, retry: false });
}

export function useWorkspaceDeliveriesQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceDeliveries(id), queryFn: () => api.workspaceDeliveries(id), enabled, retry: false, refetchInterval: 8000 });
}

export function useRetryDeliveryMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (deliveryId: string) => api.retryDelivery(workspaceId, deliveryId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceDeliveries(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not retry delivery", error)),
  });
}

export function useReplayDeliveryMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (deliveryId: string) => api.replayDelivery(workspaceId, deliveryId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceDeliveries(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not replay delivery", error)),
  });
}

export function useWorkspaceInstallationQuery(id: string, installationId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.workspaceInstallation(id, installationId),
    queryFn: () => api.workspaceInstallation(id, installationId),
    enabled: enabled && installationId !== "",
    retry: false,
  });
}

/** All repository links in a workspace (repo-first onboarding: linked vs. unlinked). */
export function useWorkspaceRepositoryLinksQuery(id: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.workspaceRepositoryLinks(id),
    queryFn: () => api.workspaceRepositoryLinks(id),
    enabled: enabled && id !== "",
    retry: false,
  });
}

export function useInstallationRepositoriesQuery(id: string, installationId: string, query: string, enabled: boolean) {
  return useQuery({
    queryKey: [...queryKeys.installationRepositories(id, installationId), query],
    queryFn: () => api.installationRepositories(id, installationId, query.trim() !== "" ? { query: query.trim() } : {}),
    enabled: enabled && installationId !== "",
    retry: false,
  });
}

/** The project's repository link, or `null` when unlinked (404 tolerated). */
export function useProjectRepositoryLinkQuery(workspaceId: string, projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectRepositoryLink(workspaceId, projectId),
    queryFn: async () => {
      try {
        return await api.projectRepositoryLink(workspaceId, projectId);
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 404) return null;
        throw error;
      }
    },
    enabled,
    retry: false,
  });
}

function invalidateLink(queryClient: QueryClient, workspaceId: string, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.projectRepositoryLink(workspaceId, projectId) });
  invalidateAudit(queryClient);
}

export function useLinkProjectRepositoryMutation(workspaceId: string, projectId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: RepositoryLinkRequest) => api.linkProjectRepository(workspaceId, projectId, body),
    onSuccess: () => invalidateLink(queryClient, workspaceId, projectId),
    onError: (error) => notify("error", actionErrorMessage("Could not link repository", error)),
  });
}

export function useUnlinkProjectRepositoryMutation(workspaceId: string, projectId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.unlinkProjectRepository(workspaceId, projectId),
    onSuccess: () => invalidateLink(queryClient, workspaceId, projectId),
    onError: (error) => notify("error", actionErrorMessage("Could not unlink repository", error)),
  });
}

export function useSetProjectTriggersMutation(workspaceId: string, projectId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: TriggerPolicyRequest) => api.setProjectTriggers(workspaceId, projectId, body),
    onSuccess: () => invalidateLink(queryClient, workspaceId, projectId),
    onError: (error) => notify("error", actionErrorMessage("Could not update triggers", error)),
  });
}

function invalidateInstallations(queryClient: QueryClient, workspaceId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceInstallations(workspaceId) });
  invalidateAudit(queryClient);
}

export function useProviderInstallUrlMutation(workspaceId: string) {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (args: { configId: string; onboard?: { autoScan?: boolean; pipelinePath?: string; branchFilter?: string } }) => api.providerInstallUrl(workspaceId, args.configId, args.onboard),
    onError: (error) => notify("error", actionErrorMessage("Could not start provider install", error)),
  });
}

export function useRescanInstallationMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (installationId: string) => api.rescanInstallation(workspaceId, installationId),
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceInstallations(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceRepositoryLinks(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) });
      invalidateAudit(queryClient);
      notify("success", `Scan complete: ${r.created} created, ${r.archived} archived.`);
    },
    onError: (error) => notify("error", actionErrorMessage("Could not rescan", error)),
  });
}

export function useSetInstallationScanMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (args: { installationId: string; autoScanEnabled: boolean; pipelinePath?: string; branchFilter?: string; discoverPullRequests?: boolean; syncMembers?: boolean }) => api.setInstallationScan(workspaceId, args.installationId, { autoScanEnabled: args.autoScanEnabled, ...(args.pipelinePath !== undefined ? { pipelinePath: args.pipelinePath } : {}), ...(args.branchFilter !== undefined ? { branchFilter: args.branchFilter } : {}), ...(args.discoverPullRequests !== undefined ? { discoverPullRequests: args.discoverPullRequests } : {}), ...(args.syncMembers !== undefined ? { syncMembers: args.syncMembers } : {}) }),
    onSuccess: (dto) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceInstallations(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceInstallation(workspaceId, dto.id) });
      invalidateAudit(queryClient);
    },
    onError: (error) => notify("error", actionErrorMessage("Could not update auto-onboarding", error)),
  });
}

export function useSyncMembersMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (installationId: string) => api.syncInstallationMembers(workspaceId, installationId),
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceMembers(workspaceId) });
      invalidateAudit(queryClient);
      notify("success", `Member sync complete: ${r.mapped} mapped, ${r.unmatched} unmatched, ${r.removed} removed.`);
    },
    onError: (error) => notify("error", actionErrorMessage("Could not sync members", error)),
  });
}

export function useAccountIdentitiesQuery() {
  return useQuery({ queryKey: ["profile", "identities"] as const, queryFn: () => api.listAccountIdentities() });
}

export function useLinkableProvidersQuery() {
  return useQuery({ queryKey: ["profile", "link-providers"] as const, queryFn: () => api.listLinkableProviders() });
}

export function useStartAccountLinkMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (configId: string) => api.startAccountLink(configId),
    onSuccess: (r) => { window.location.href = r.url; },
    onError: (error) => notify("error", actionErrorMessage("Could not start account link", error)),
  });
}

export function useUnlinkAccountMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (configId: string) => api.unlinkAccountIdentity(configId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["profile", "identities"] }); },
    onError: (error) => notify("error", actionErrorMessage("Could not unlink account", error)),
  });
}

export function useConnectInstallationMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (args: { configId: string; providerInstallationId: string; baseUrl?: string; onboard?: { autoScan?: boolean; pipelinePath?: string; branchFilter?: string } }) =>
      api.connectInstallation(workspaceId, args.configId, {
        providerInstallationId: args.providerInstallationId,
        ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
        ...(args.onboard?.autoScan === true ? { autoScan: true } : {}),
        ...(args.onboard?.pipelinePath !== undefined ? { pipelinePath: args.onboard.pipelinePath } : {}),
        ...(args.onboard?.branchFilter !== undefined ? { branchFilter: args.onboard.branchFilter } : {}),
      }),
    onSuccess: () => invalidateInstallations(queryClient, workspaceId),
    onError: (error) => notify("error", actionErrorMessage("Could not connect provider", error)),
  });
}

export function useSyncInstallationMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (installationId: string) => api.syncInstallation(workspaceId, installationId),
    onSuccess: () => invalidateInstallations(queryClient, workspaceId),
    onError: (error) => notify("error", actionErrorMessage("Could not synchronize installation", error)),
  });
}

export function useDisconnectInstallationMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (installationId: string) => api.disconnectInstallation(workspaceId, installationId),
    onSuccess: () => invalidateInstallations(queryClient, workspaceId),
    onError: (error) => notify("error", actionErrorMessage("Could not disconnect installation", error)),
  });
}

// Admin-managed source-control provider apps.
export function useSourceControlProvidersQuery(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.sourceControlProviders, queryFn: () => api.sourceControlProviders(), enabled, retry: false });
}

export function useCreateSourceControlProviderMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (req: PutSourceControlProviderRequest) => api.createSourceControlProvider(req),
    onSuccess: (dto) => { void queryClient.invalidateQueries({ queryKey: queryKeys.sourceControlProviders }); invalidateAudit(queryClient); notify("success", `${dto.displayName} app added.`); },
    onError: (error) => notify("error", actionErrorMessage("Could not add provider app", error)),
  });
}

export function useUpdateSourceControlProviderMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, req }: { id: string; req: PutSourceControlProviderRequest }) => api.updateSourceControlProvider(id, req),
    onSuccess: (dto) => { void queryClient.invalidateQueries({ queryKey: queryKeys.sourceControlProviders }); invalidateAudit(queryClient); notify("success", `${dto.displayName} settings saved.`); },
    onError: (error) => notify("error", actionErrorMessage("Could not save provider settings", error)),
  });
}

export function useDeleteSourceControlProviderMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.deleteSourceControlProvider(id),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.sourceControlProviders }); invalidateAudit(queryClient); notify("success", "Provider app removed."); },
    onError: (error) => notify("error", actionErrorMessage("Could not remove provider app", error)),
  });
}

export function useTestSourceControlProviderMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.testSourceControlProvider(id),
    onSuccess: (res) => notify(res.ok ? "success" : "error", res.detail ?? (res.ok ? "Connection OK." : "Connection failed.")),
    onError: (error) => notify("error", actionErrorMessage("Could not test connection", error)),
  });
}

/** Begin the redirect install from the admin shell; the browser follows the returned URL. */
export function useConnectSourceControlProviderMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.connectSourceControlProvider(id),
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (error) => notify("error", actionErrorMessage("Could not start connect", error)),
  });
}

/** Repo-first onboarding: create a project from a repository AND link it in one step. */
export function useCreateProjectFromRepoMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: async (args: { name: string; repo: string; branch: string | null; pipelinePath: string; installationId: string; providerRepositoryId: string; defaultBranch: string | null }) => {
      const project = await api.createWorkspaceProject(workspaceId, {
        name: args.name,
        repo: args.repo,
        file: args.pipelinePath,
        ...(args.branch !== null ? { branch: args.branch } : {}),
      } as WorkspaceProjectRequest);
      await api.linkProjectRepository(workspaceId, project.id, {
        installationId: args.installationId,
        providerRepositoryId: args.providerRepositoryId,
        pipelinePath: args.pipelinePath,
        ...(args.defaultBranch !== null ? { defaultBranch: args.defaultBranch } : {}),
      } as RepositoryLinkRequest);
      return project;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceRepositoryLinks(workspaceId) });
      invalidateAudit(queryClient);
    },
    onError: (error) => notify("error", actionErrorMessage("Could not create project from repository", error)),
  });
}

export function useLoginMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.login,
    onSuccess: (res) => {
      // `mfa_required` has NO session yet — don't refetch `me` (it would 401). The
      // page shows the second-factor step; invalidation happens after completion.
      if (res.status !== "mfa_required") void queryClient.invalidateQueries();
    },
    onError: (error) => notify("error", actionErrorMessage("Could not sign in", error)),
  });
}

/** Complete the second factor (or a recovery code) after the password step. */
export function useMfaCompleteMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (code: string) => api.mfaComplete(code),
    onSuccess: (me) => { queryClient.setQueryData(queryKeys.me, me); void queryClient.invalidateQueries(); },
    onError: (error) => notify("error", actionErrorMessage("Could not verify the code", error)),
  });
}

export function useMfaStatusQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.mfa, queryFn: api.mfaStatus, enabled, retry: false });
}

export function useEnrollMfaMutation() {
  return useMutation({ mutationFn: (currentPassword: string) => api.enrollMfa(currentPassword) });
}

export function useConfirmMfaMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => api.confirmMfaEnroll(code),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.mfa }); void queryClient.invalidateQueries({ queryKey: queryKeys.me }); },
  });
}

export function useDisableMfaMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ currentPassword, code }: { currentPassword: string; code: string }) => api.disableMfa(currentPassword, code),
    onSuccess: () => { notify("success", "MFA disabled"); void queryClient.invalidateQueries(); },
    onError: (error) => notify("error", actionErrorMessage("Could not disable MFA", error)),
  });
}

export function useRegenerateRecoveryCodesMutation() {
  return useMutation({ mutationFn: ({ currentPassword, code }: { currentPassword: string; code: string }) => api.regenerateRecoveryCodes(currentPassword, code) });
}

/** Verify a factor to satisfy a step-up challenge, then invalidate `me` so the
 * refreshed assurance is reflected. */
export function useStepUpMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => api.mfaStepUp(code),
    onSuccess: (me) => { queryClient.setQueryData(queryKeys.me, me); },
  });
}

export function useAdminResetMfaMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.adminResetMfa(id, reason),
    onSuccess: () => { notify("success", "MFA reset"); void queryClient.invalidateQueries({ queryKey: queryKeys.users }); },
    onError: (error) => notify("error", actionErrorMessage("Could not reset MFA", error)),
  });
}

/** Public registration availability. Failing closed is handled in
 * `api.authOptions`, so this never errors; kept fresh but cheap. */
export function useAuthOptionsQuery() {
  return useQuery({ queryKey: queryKeys.authOptions, queryFn: api.authOptions, retry: false, staleTime: 60_000 });
}

/** Self-service registration. Seeds `me` before invalidating (like setup) so the
 * App redirect sees the authenticated principal immediately. */
export function useRegisterMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.register,
    onSuccess: (res) => {
      // Registration only ever yields authenticated | enrollment_required (both
      // carry `me`); the mfa_required branch never occurs for a brand-new account.
      if (res.status !== "mfa_required") queryClient.setQueryData(queryKeys.me, res.me);
      void queryClient.invalidateQueries();
    },
    onError: (error) => notify("error", actionErrorMessage("Could not create your account", error)),
  });
}

export function useVerifySetupMutation() {
  return useMutation({ mutationFn: (tempPassword: string) => api.verifySetup(tempPassword) });
}

export function useSetupMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.setup,
    onSuccess: (me) => {
      // Seed `me` with the now-authenticated principal *before* refetching, so the
      // stale `setupRequired: true` is cleared immediately. Otherwise the App-level
      // redirect effect sees the retained-stale value and bounces back to /setup.
      queryClient.setQueryData(queryKeys.me, me);
      void queryClient.invalidateQueries();
    },
    onError: (error) => notify("error", actionErrorMessage("Could not complete setup", error)),
  });
}

export function useLogoutMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.logout,
    onSuccess: () => { void queryClient.invalidateQueries(); },
    onError: (error) => notify("error", actionErrorMessage("Could not sign out", error)),
  });
}

export function useUpdateProfileMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").UpdateProfileRequest) => api.updateProfile(body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.me }); notify("success", "Profile updated."); },
    onError: (error) => notify("error", actionErrorMessage("Could not update profile", error)),
  });
}

export function useRotateOwnTokenMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.rotateOwnToken(),
    onSuccess: () => notify("success", "API token generated — copy it now; it won't be shown again."),
    onError: (error) => notify("error", actionErrorMessage("Could not generate API token", error)),
  });
}

export function useDeleteAccountMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.deleteAccount(),
    onSuccess: () => { void queryClient.invalidateQueries(); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete account", error)),
  });
}

export function useChangePasswordMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.changePassword,
    onSuccess: () => { void queryClient.invalidateQueries(); notify("success", "Password changed."); },
    onError: (error) => notify("error", actionErrorMessage("Could not change password", error)),
  });
}

export function useQueueQuery() {
  return useQuery({
    queryKey: queryKeys.queue,
    queryFn: api.queue,
    staleTime: 4000,
    refetchInterval: (query) => {
      const data = query.state.data;
      return adaptivePollingInterval((data?.queued ?? 0) > 0 || (data?.running ?? 0) > 0);
    },
  });
}

export function useMetricsSummaryQuery() {
  return useQuery({
    queryKey: queryKeys.metricsSummary,
    queryFn: api.metricsSummary,
    refetchInterval: 30000,
    staleTime: 30000,
    retry: false,
  });
}

export function useRunSearchQuery(q: string) {
  return useQuery({
    queryKey: ["search", q] as const,
    queryFn: () => api.search(q, 8),
    enabled: q.trim().length > 0,
    retry: false,
  });
}

export function useUsersQuery(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.users, queryFn: api.users, enabled, retry: false });
}

export function useCreateUserMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.createUser,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.users }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create user", error)),
  });
}

export function useCreateServiceAccountMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.createServiceAccount,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.users }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create service account", error)),
  });
}

export function useSetUserRoleMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, role }: { id: string; role: import("@flowwright/api-contract").Role }) => api.setUserRole(id, role),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.users }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not change role", error)),
  });
}

export function useDeleteUserMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.deleteUser,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.users }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete user", error)),
  });
}

export function useRotateUserTokenMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.rotateUserToken,
    onSuccess: () => invalidateAudit(queryClient),
    onError: (error) => notify("error", actionErrorMessage("Could not rotate token", error)),
  });
}

// --- worker identities ----------------------------------------------

export function useWorkerIdentitiesQuery(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workerIdentities, queryFn: api.workerIdentities, enabled, retry: false });
}

export function useCreateWorkerIdentityMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").CreateWorkerIdentityRequest) => api.createWorkerIdentity(body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workerIdentities }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create worker identity", error)),
  });
}

export function useUpdateWorkerIdentityMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ name, body }: { name: string; body: import("@flowwright/api-contract").UpdateWorkerIdentityRequest }) => api.updateWorkerIdentity(name, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workerIdentities }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not update worker identity", error)),
  });
}

export function useDeleteWorkerIdentityMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (name: string) => api.deleteWorkerIdentity(name),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workerIdentities }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete worker identity", error)),
  });
}

export function useRotateWorkerIdentityTokenMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (name: string) => api.rotateWorkerIdentityToken(name),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workerIdentities }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not rotate enrollment token", error)),
  });
}

export function useConfigQuery() {
  return useQuery({
    queryKey: queryKeys.config,
    queryFn: api.config,
    retry: false,
    refetchInterval: 300000,
    staleTime: 300000,
    refetchOnWindowFocus: true,
  });
}

export function useHealthQuery() {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: api.health,
    retry: false,
    refetchInterval: 10000,
  });
}

export function useRunsQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.runs,
    queryFn: api.runs,
    enabled,
    staleTime: 4000,
    refetchInterval: enabled ? (query) => adaptivePollingInterval((query.state.data ?? []).some(runIsActive)) : false,
  });
}

export function useProjectQuery(projectId: string) {
  return useQuery({
    queryKey: queryKeys.project(projectId),
    queryFn: () => api.project(projectId),
    enabled: projectId !== "",
    staleTime: 30000,
    refetchInterval: 30000,
  });
}

export function useRunQuery(runId: string, options: QueryOptions = {}) {
  return useQuery({
    queryKey: queryKeys.run(runId),
    queryFn: () => api.run(runId),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchInterval ?? false,
  });
}

export function useProjectRunQuery(workspaceId: string, projectId: string, runNumber: string, options: QueryOptions = {}) {
  return useQuery({
    queryKey: queryKeys.projectRun(workspaceId, projectId, runNumber),
    queryFn: () => api.projectRun(workspaceId, projectId, runNumber),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchInterval ?? false,
  });
}

export function useRunEventsQuery(runId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.runEvents(runId),
    queryFn: () => api.runEvents(runId),
    enabled,
    retry: false,
  });
}

export function useRunComparisonQuery(runId: string, against?: string) {
  return useQuery({
    queryKey: queryKeys.compare(runId, against),
    queryFn: () => api.compareRun(runId, against),
    retry: false,
  });
}

export function useArtifactsQuery(runId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.artifacts(runId),
    queryFn: () => api.artifacts(runId),
    enabled,
    retry: false,
  });
}

export function useTestResultsQuery(runId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.tests(runId),
    queryFn: () => api.tests(runId),
    enabled,
    retry: false,
  });
}

export function useStorageQuery() {
  return useQuery({
    queryKey: queryKeys.storage,
    queryFn: api.storage,
    refetchInterval: 30000,
    retry: false,
  });
}

export function useWorkersQuery() {
  return useQuery({
    queryKey: queryKeys.workers,
    queryFn: api.workers,
    refetchInterval: 3000,
  });
}

export function useWorkerQuery(id: string) {
  return useQuery({
    queryKey: queryKeys.worker(id),
    queryFn: () => api.worker(id),
    retry: false,
    refetchInterval: 3000,
  });
}

export function useAuditQuery() {
  return useQuery({
    queryKey: queryKeys.audit,
    queryFn: api.audit,
    refetchInterval: 15000,
    staleTime: 15000,
    retry: false,
  });
}

export function useCreateWorkspaceProjectMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: WorkspaceProjectRequest) => api.createWorkspaceProject(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) }); invalidateAudit(queryClient); },
  });
}

export function useUpdateWorkspaceProjectMutation(workspaceId: string, projectId: string, onUpdated: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: WorkspaceProjectRequest) => api.updateWorkspaceProject(workspaceId, projectId, body),
    onSuccess: () => { onUpdated(); void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProject(workspaceId, projectId) }); void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) }); invalidateAudit(queryClient); },
  });
}

export function useArchiveWorkspaceProjectMutation(workspaceId: string, projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (archived: boolean) => api.archiveWorkspaceProject(workspaceId, projectId, archived),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProject(workspaceId, projectId) }); void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) }); invalidateAudit(queryClient); },
  });
}

export function useDeleteWorkspaceProjectMutation(workspaceId: string, projectId: string, onDeleted: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteWorkspaceProject(workspaceId, projectId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) }); invalidateAudit(queryClient); onDeleted(); },
  });
}

export function useTriggerWorkspaceProjectMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { projectId: string; branch?: string }) => api.triggerWorkspaceProject(workspaceId, vars.projectId, vars.branch ? { branch: vars.branch } : undefined),
    onSuccess: (_queued, { projectId }) => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProject(workspaceId, projectId) }); void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProjects(workspaceId) }); invalidateRuns(queryClient); },
  });
}

export function useValidateWorkspaceProjectMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => api.validateWorkspaceProject(workspaceId, projectId),
    onSuccess: () => { invalidateRuns(queryClient); },
  });
}

export function useProjectConfigVersionsQuery(workspaceId: string, projectId: string) {
  return useQuery({ queryKey: queryKeys.projectConfigVersions(workspaceId, projectId), queryFn: () => api.projectConfigVersions(workspaceId, projectId), retry: false });
}

export function useRestoreProjectConfigVersionMutation(workspaceId: string, projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (seq: number) => api.restoreProjectConfigVersion(workspaceId, projectId, seq),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectConfigVersions(workspaceId, projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceProject(workspaceId, projectId) });
      invalidateAudit(queryClient);
    },
  });
}

// --- credentials ---------------------------------------------------

export function useCredentialsQuery(projectId?: string, opts?: QueryOptions) {
  return useQuery({
    queryKey: queryKeys.credentials(projectId),
    queryFn: () => api.listCredentials(projectId),
    enabled: opts?.enabled ?? true,
    retry: false,
  });
}

export function useCredentialQuery(id: string, opts?: QueryOptions) {
  return useQuery({
    queryKey: queryKeys.credential(id),
    queryFn: () => api.credential(id),
    enabled: opts?.enabled ?? true,
    retry: false,
  });
}

function invalidateCredentials(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["credentials"] });
  void queryClient.invalidateQueries({ queryKey: ["credential"] });
}

export function useCreateCredentialMutation(onCreated?: () => void) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: unknown) => api.createCredential(body),
    onSuccess: () => {
      invalidateCredentials(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Credential created.");
      onCreated?.();
    },
    onError: (error) => notify("error", actionErrorMessage("Could not create credential", error)),
  });
}

export function useRotateCredentialMutation(id: string, onRotated?: () => void) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: unknown) => api.rotateCredential(id, body),
    onSuccess: () => {
      invalidateCredentials(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Credential value rotated.");
      onRotated?.();
    },
    onError: (error) => notify("error", actionErrorMessage("Could not rotate credential", error)),
  });
}

export function useDeleteCredentialMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.deleteCredential(id),
    onSuccess: () => {
      invalidateCredentials(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Credential deleted.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not delete credential", error)),
  });
}

export function useTriggerRunMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.triggerRun,
    onSuccess: (_queued, projectId) => {
      invalidateProject(queryClient, projectId);
      invalidateRuns(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not trigger run", error));
    },
  });
}

export function useCreateProjectMutation(onCreated: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: api.createProject,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      invalidateAudit(queryClient);
      onCreated();
    },
  });
}

export function useUpdateProjectMutation(projectId: string, onUpdated: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateProjectRequest) => api.updateProject(projectId, body),
    onSuccess: () => {
      onUpdated();
      invalidateProject(queryClient, projectId);
      invalidateAudit(queryClient);
    },
  });
}

export function useArchiveProjectMutation(projectId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (archived: boolean) => api.archiveProject(projectId, archived),
    onSuccess: () => {
      invalidateProject(queryClient, projectId);
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not update archive state", error));
    },
  });
}

export function useDeleteProjectMutation(projectId: string, onDeleted: () => void) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.deleteProject(projectId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs });
      invalidateAudit(queryClient);
      onDeleted();
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not delete project", error));
    },
  });
}

export function useCancelRunMutation(runId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.cancelRun(runId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.run(runId) });
      invalidateRuns(queryClient);
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not cancel run", error));
    },
  });
}

export function useRetryRunMutation(onQueued: (runId: string) => void) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.retryRun,
    onSuccess: (queued) => {
      onQueued(queued.runId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.run(queued.runId) });
      invalidateRuns(queryClient);
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not retry run", error));
    },
  });
}

export function useReplayRunMutation(onQueued: (runId: string) => void) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.replayRun,
    onSuccess: (queued) => {
      onQueued(queued.runId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.run(queued.runId) });
      invalidateRuns(queryClient);
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not replay run", error));
    },
  });
}

export function useDrainWorkerMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, draining }: { id: string; draining: boolean }) => api.drainWorker(id, draining),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers });
      void queryClient.invalidateQueries({ queryKey: ["worker"] });
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not update worker drain state", error));
    },
  });
}

export function useRemoveWorkerMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.removeWorker,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers });
      void queryClient.invalidateQueries({ queryKey: ["worker"] });
      invalidateAudit(queryClient);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not remove worker", error));
    },
  });
}

export function useUpdateConfigMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  // Changing auth mode / MFA policy / other config is step-up-gated: an
  // enrolled admin re-verifies a factor if their assurance is stale, then retries.
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").UpdateConfigRequest) => runWithStepUp(() => api.updateConfig(body)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.config });
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
      invalidateAudit(queryClient);
      notify("success", "Settings saved.");
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not save settings", error));
    },
  });
}

export function useReloadConfigMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.reloadConfig(),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.config });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      invalidateAudit(queryClient);
      notify("success", result.restartRequired.length > 0 ? `Config reloaded. Restart required for: ${result.restartRequired.join(", ")}.` : "Config file reloaded.");
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not reload config", error));
    },
  });
}

export function useOutboundProxyQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.outboundProxy, queryFn: () => api.outboundProxy(), enabled });
}

export function useUpdateOutboundProxyMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: (body: import("./api").UpdateOutboundProxyConfigBody) => runWithStepUp(() => api.updateOutboundProxy(body)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.outboundProxy });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workers });
      invalidateAudit(queryClient);
      notify("success", "Outbound proxy saved.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not save the outbound proxy", error)),
  });
}

export function useDeleteOutboundProxyMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: () => runWithStepUp(() => api.deleteOutboundProxy()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.outboundProxy });
      invalidateAudit(queryClient);
      notify("success", "Outbound proxy disabled.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not disable the outbound proxy", error)),
  });
}

export function useTestOutboundProxyMutation() {
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: (body: import("./api").UpdateOutboundProxyConfigBody & { destination?: string }) => runWithStepUp(() => api.testOutboundProxy(body)),
  });
}

export function useSmtpConfigQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.smtpConfig, queryFn: () => api.smtpConfig(), enabled });
}

export function useUpdateSmtpConfigMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: (body: import("./api").UpdateSmtpConfigBody) => runWithStepUp(() => api.updateSmtpConfig(body)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.smtpConfig });
      invalidateAudit(queryClient);
      notify("success", "Email settings saved.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not save the email settings", error)),
  });
}

export function useDeleteSmtpConfigMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: () => runWithStepUp(() => api.deleteSmtpConfig()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.smtpConfig });
      invalidateAudit(queryClient);
      notify("success", "Email delivery disabled.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not disable email delivery", error)),
  });
}

export function useTestSmtpConfigMutation() {
  const { runWithStepUp } = useStepUp();
  return useMutation({
    mutationFn: (to: string) => runWithStepUp(() => api.testSmtpConfig(to)),
  });
}

// --- instance-wide announcement banners ------------

function invalidateAnnouncements(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.announcements });
  void queryClient.invalidateQueries({ queryKey: queryKeys.activeAnnouncements });
}

/** The active-banner read, for any signed-in user. Polls so a newly published
 * announcement appears without a reload. */
export function useActiveAnnouncementsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.activeAnnouncements,
    queryFn: () => api.activeAnnouncements(),
    enabled,
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useAnnouncementsQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.announcements, queryFn: () => api.announcements(), enabled });
}

export function useCreateAnnouncementMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("./api").AnnouncementWriteBody) => api.createAnnouncement(body),
    onSuccess: () => {
      invalidateAnnouncements(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Announcement published.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not publish the announcement", error)),
  });
}

export function useUpdateAnnouncementMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: import("./api").AnnouncementWriteBody }) => api.updateAnnouncement(id, body),
    onSuccess: () => {
      invalidateAnnouncements(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Announcement saved.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not save the announcement", error)),
  });
}

export function useDeleteAnnouncementMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.deleteAnnouncement(id),
    onSuccess: () => {
      invalidateAnnouncements(queryClient);
      invalidateAudit(queryClient);
      notify("success", "Announcement deleted.");
    },
    onError: (error) => notify("error", actionErrorMessage("Could not delete the announcement", error)),
  });
}

// --- in-app notification inbox ---------------------

function invalidateInbox(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox });
}

export function useUnreadCountQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.inboxUnread,
    queryFn: api.unreadNotifications,
    enabled,
    retry: false,
    refetchInterval: 15000,
    staleTime: 15000,
  });
}

export interface InboxFilters { unread?: boolean; category?: string; workspaceId?: string }

/** Cursor-paged inbox; `data.pages[n].items` accumulate under "load more". */
export function useInboxQuery(filters: InboxFilters = {}, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.inbox, filters.unread ?? false, filters.category ?? "", filters.workspaceId ?? ""] as const,
    queryFn: ({ pageParam }) => api.notifications({ limit: 25, ...(pageParam ? { cursor: pageParam } : {}), ...filters }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
    retry: false,
  });
}

export function useInboxPatchMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: import("@flowwright/api-contract").NotificationPatchRequest }) => api.patchNotification(id, body),
    onSuccess: () => invalidateInbox(queryClient),
    onError: (error) => notify("error", actionErrorMessage("Could not update notification", error)),
  });
}

export function useMarkAllReadMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (ids?: string[]) => api.markNotificationsRead(ids),
    onSuccess: () => invalidateInbox(queryClient),
    onError: (error) => notify("error", actionErrorMessage("Could not mark notifications read", error)),
  });
}

export function useNotificationPreferencesQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.notificationPreferences, queryFn: api.notificationPreferences, enabled, retry: false });
}

export function useSaveNotificationPreferencesMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").PutNotificationPreferencesRequest) => api.putNotificationPreferences(body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.notificationPreferences }); },
    onError: (error) => notify("error", actionErrorMessage("Could not save notification preferences", error)),
  });
}

export function useSaveDigestSettingsMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: { timezone?: string | null; digestHour?: number | null }) => api.putNotificationDigestSettings(body),
    onError: (error) => notify("error", actionErrorMessage("Could not save digest schedule", error)),
  });
}

export function useSendEmailVerificationMutation() {
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: () => api.sendNotificationEmailVerification(),
    onError: (error) => notify("error", actionErrorMessage("Could not send verification code", error)),
  });
}

export function useConfirmEmailVerificationMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (code: string) => api.confirmNotificationEmailVerification(code),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.notificationPreferences }); },
    onError: (error) => notify("error", actionErrorMessage("Could not verify email", error)),
  });
}

export function useMySubscriptionsQuery(enabled = true) {
  return useQuery({ queryKey: queryKeys.notificationSubscriptions, queryFn: api.notificationSubscriptions, enabled, retry: false });
}

export function useCreateSubscriptionMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").CreateNotificationSubscriptionRequest) => api.createNotificationSubscription(body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.notificationSubscriptions }); },
    onError: (error) => notify("error", actionErrorMessage("Could not watch this resource", error)),
  });
}

export function useDeleteSubscriptionMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (id: string) => api.deleteNotificationSubscription(id),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.notificationSubscriptions }); },
    onError: (error) => notify("error", actionErrorMessage("Could not remove subscription", error)),
  });
}

export function useWorkspaceNotificationDefaultsQuery(id: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceNotificationDefaults(id), queryFn: () => api.workspaceNotificationDefaults(id), enabled, retry: false });
}

export function useSaveWorkspaceNotificationDefaultsMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("@flowwright/api-contract").PutNotificationPreferencesRequest) => api.putWorkspaceNotificationDefaults(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationDefaults(workspaceId) }); },
    onError: (error) => notify("error", actionErrorMessage("Could not save notification defaults", error)),
  });
}

// --- Workspace notification channels ---

export function useWorkspaceNotificationChannelsQuery(workspaceId: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId), queryFn: () => api.workspaceNotificationChannels(workspaceId), enabled, retry: false });
}

export function useCreateNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("./api").NotificationChannelWriteBody) => api.createWorkspaceNotificationChannel(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create channel", error)),
  });
}

export function useUpdateNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ channelId, body }: { channelId: string; body: import("./api").NotificationChannelWriteBody }) => api.updateWorkspaceNotificationChannel(workspaceId, channelId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not update channel", error)),
  });
}

export function useDeleteNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (channelId: string) => api.deleteWorkspaceNotificationChannel(workspaceId, channelId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not delete channel", error)),
  });
}

export function useTestNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (channelId: string) => api.testWorkspaceNotificationChannel(workspaceId, channelId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); notify("success", "Test notification sent."); },
    // The test outcome updates lastDeliveryAt/lastError either way.
    onError: (error) => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); notify("error", actionErrorMessage("Channel test failed", error)); },
  });
}

export function useGcMutation() {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: api.runGc,
    onSuccess: (report) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
      invalidateAudit(queryClient);
      notify("success", `GC pruned ${report.prunedRuns} run(s), freed ${fmtBytes(report.freedBytes)}.`);
    },
    onError: (error) => {
      notify("error", actionErrorMessage("Could not run garbage collection", error));
    },
  });
}
