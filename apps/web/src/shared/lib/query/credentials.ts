import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys, type QueryOptions } from "./keys";
import { invalidateAudit, actionErrorMessage } from "./helpers";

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
