import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useNotificationStore } from "../notifications";
import { queryKeys } from "./keys";
import { invalidateAudit, actionErrorMessage } from "./helpers";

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
    mutationFn: (body: import("../api").AnnouncementWriteBody) => api.createAnnouncement(body),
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
    mutationFn: ({ id, body }: { id: string; body: import("../api").AnnouncementWriteBody }) => api.updateAnnouncement(id, body),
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
