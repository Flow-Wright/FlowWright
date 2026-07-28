import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateProjectRequest, WorkspaceProjectRequest } from "@flowwright/api-contract";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { useStepUp } from "../../ui/StepUpDialog";
import { fmtBytes } from "../util";
import { queryKeys, adaptivePollingInterval, type QueryOptions } from "./keys";
import { runIsActive, invalidateAudit, invalidateProject, invalidateRuns, actionErrorMessage } from "./helpers";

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

const AUDIT_PAGE_SIZE = 200;

/** Cursor-paged audit log; `data.pages` accumulate under "load more". */
export function useAuditQuery() {
  return useInfiniteQuery({
    queryKey: queryKeys.audit,
    queryFn: ({ pageParam }) => api.audit({ limit: AUDIT_PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.length < AUDIT_PAGE_SIZE ? undefined : last[last.length - 1]?.seq),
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
    mutationFn: (body: import("../api").UpdateOutboundProxyConfigBody) => runWithStepUp(() => api.updateOutboundProxy(body)),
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
    mutationFn: (body: import("../api").UpdateOutboundProxyConfigBody & { destination?: string }) => runWithStepUp(() => api.testOutboundProxy(body)),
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
    mutationFn: (body: import("../api").UpdateSmtpConfigBody) => runWithStepUp(() => api.updateSmtpConfig(body)),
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
