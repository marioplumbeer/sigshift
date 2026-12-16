// The activity entry that carries the approval buttons: the newest approval request,
// while the task waits for the user. Entries come newest first. -1 when there is none.
export function pendingIndex(activity, waitingForUser) {
  if (!waitingForUser) return -1;
  return activity.findIndex((a) => a.kind === 'approval_request');
}
