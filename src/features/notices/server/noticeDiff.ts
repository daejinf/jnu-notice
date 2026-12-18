import type { Notice } from "@/types/notice";
import { getNoticeIdentity } from "@/features/notices/server/noticeIdentity";

export function findNewNotices(currentNotices: Notice[], storedNotices: Notice[]) {
  const storedIdentities = new Set(storedNotices.map(getNoticeIdentity));

  // Several subscriptions can point to the same board. Announce each URL once.
  return currentNotices.filter((notice) => {
    const identity = getNoticeIdentity(notice);
    if (storedIdentities.has(identity)) return false;
    storedIdentities.add(identity);
    return true;
  });
}
