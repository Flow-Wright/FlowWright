import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys } from "./keys";
import { invalidateAudit, actionErrorMessage } from "./helpers";

// --- Workspace notification channels ---

export function useWorkspaceNotificationChannelsQuery(workspaceId: string, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId), queryFn: () => api.workspaceNotificationChannels(workspaceId), enabled, retry: false });
}

export function useCreateNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: (body: import("../api").NotificationChannelWriteBody) => api.createWorkspaceNotificationChannel(workspaceId, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceNotificationChannels(workspaceId) }); invalidateAudit(queryClient); },
    onError: (error) => notify("error", actionErrorMessage("Could not create channel", error)),
  });
}

export function useUpdateNotificationChannelMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  const notify = useNotificationStore((s) => s.notify);
  return useMutation({
    mutationFn: ({ channelId, body }: { channelId: string; body: import("../api").NotificationChannelWriteBody }) => api.updateWorkspaceNotificationChannel(workspaceId, channelId, body),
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
