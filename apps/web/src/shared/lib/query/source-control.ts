import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { PutSourceControlProviderRequest, RepositoryLinkRequest, TriggerPolicyRequest, WorkspaceProjectRequest } from "@flowwright/api-contract";
import { api, ApiRequestError } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys } from "./keys";
import { invalidateAudit, actionErrorMessage } from "./helpers";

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
