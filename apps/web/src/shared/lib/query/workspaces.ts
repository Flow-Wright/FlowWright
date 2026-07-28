import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys, adaptivePollingInterval } from "./keys";
import { runIsActive, invalidateAudit, actionErrorMessage } from "./helpers";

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

const WORKSPACE_AUDIT_PAGE_SIZE = 200;

/** Cursor-paged workspace audit log; `data.pages` accumulate under "load more". */
export function useWorkspaceAuditQuery(id: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.workspaceAudit(id),
    queryFn: ({ pageParam }) => api.workspaceAudit(id, { limit: WORKSPACE_AUDIT_PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.length < WORKSPACE_AUDIT_PAGE_SIZE ? undefined : last[last.length - 1]?.seq),
    enabled,
    retry: false,
    refetchInterval: 15000,
    staleTime: 15000,
  });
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
