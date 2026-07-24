import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys } from "./keys";
import { actionErrorMessage } from "./helpers";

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
