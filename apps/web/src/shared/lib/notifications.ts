import { create } from "zustand";

export type NotificationKind = "error" | "success" | "info";

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  message: string;
}

interface NotificationState {
  notifications: AppNotification[];
  notify: (kind: NotificationKind, message: string) => void;
  dismiss: (id: string) => void;
}

export const useNotificationStore = create<NotificationState>((set) => ({
  notifications: [],
  notify: (kind, message) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    set((state) => ({ notifications: [...state.notifications, { id, kind, message }].slice(-4) }));
    window.setTimeout(() => {
      set((state) => ({ notifications: state.notifications.filter((n) => n.id !== id) }));
    }, 6000);
  },
  dismiss: (id) => {
    set((state) => ({ notifications: state.notifications.filter((n) => n.id !== id) }));
  },
}));
