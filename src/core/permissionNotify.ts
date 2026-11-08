// Debounced, deduplicated "Permission Requested" notifications.
// Auto-accepted permissions are replied to within milliseconds, so the
// notification is delayed and cancelled if a reply for the same id arrives.

export const PERMISSION_NOTIFY_DELAY_MS = 3000;
const MAX_SEEN = 500;

export function createPermissionNotifier(
  send: (permId: string) => void,
  delayMs: number = PERMISSION_NOTIFY_DELAY_MS,
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const seen = new Set<string>(); // ids already scheduled/sent: never notify twice

  return {
    /** Returns false when the id is a duplicate (event re-delivered). */
    asked(permId: string): boolean {
      if (!permId || seen.has(permId)) return false;
      seen.add(permId);
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value as string);
      timers.set(permId, setTimeout(() => {
        timers.delete(permId);
        send(permId);
      }, delayMs));
      return true;
    },
    /** Cancels the pending notification (auto-accepted / answered elsewhere). */
    replied(permId: string) {
      const t = timers.get(permId);
      if (t) clearTimeout(t);
      timers.delete(permId);
    },
  };
}
