import { createContext } from 'svelte';

// The navbar and settings should use one per-layout count, even during
// navigation. Never carry pending responses across accounts or read actions.
interface NotificationStatus {
  readonly unread: number;
  markRead: (userId: string, all: boolean) => void;
}

export const [getNotificationStatus, setNotificationStatus] = createContext<NotificationStatus>();
