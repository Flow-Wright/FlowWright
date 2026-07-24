import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys } from "./keys";
import { invalidateAudit, actionErrorMessage } from "./helpers";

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
