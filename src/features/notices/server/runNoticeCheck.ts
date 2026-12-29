import { setTimeout as delay } from "node:timers/promises";
import type { NoticeSourceType } from "@/types/notice";
import { enabledCenterBoardConfigs } from "@/features/notices/config/centerBoards";
import { schoolBoardAllCategory } from "@/features/notices/config/schoolBoardCategories";
import { enabledCollegeBoardConfigs } from "@/features/notices/config/collegeBoards";
import { enabledDepartmentConfigs } from "@/features/notices/config/departments";
import { fetchMultipleCenterBoardNotices } from "@/features/notices/lib/fetchCenterBoardNotices";
import { fetchMultipleCollegeBoardNotices } from "@/features/notices/lib/fetchCollegeBoardNotices";
import { fetchMultipleDepartmentNotices } from "@/features/notices/lib/fetchDepartmentNotices";
import { fetchSchoolBoardNotices } from "@/features/notices/lib/fetchSchoolBoardNotices";
import { dedupeNotices, sortNoticesByDate } from "@/features/notices/lib/sortNotices";
import { findNewNotices } from "@/features/notices/server/noticeDiff";
import { saveNoticeCheckSnapshot } from "@/features/notices/server/noticeCheckSnapshot";
import { loadFeedNotices, loadStoredNotices, saveFeedNotices, saveNotices } from "@/features/notices/server/noticeStorage";
import { appendNoticeUpdateSnapshot, filterFreshNotices } from "@/features/notices/server/noticeUpdateHistory";
import { notifyNewNotices } from "@/features/notices/server/notifications";
import { saveRecentHotNotices } from "@/features/notices/server/fetchTodayHotNotices";
import { saveMyAlertsSnapshots } from "@/features/notices/server/myAlertsSnapshots";

export const fetchNoticePage: typeof fetch = async (url, init) => {
  // Custom center parsers already set a deadline and retry via node:http.
  if (init?.signal) return fetch(url, init);

  const request = () => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  try {
    const response = await request();
    if (![502, 503, 504].includes(response.status)) return response;
    await response.body?.cancel();
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof Error && error.name === "TimeoutError")) {
      throw error;
    }
  }
  await delay(500);
  return request();
};

export class NoticeNetworkOutage extends Error {}

const networkCodes = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ENOTFOUND",
]);

function isNetworkFailure(error: unknown) {
  // fetch wraps connection failures in TypeError. node:http wraps deadline expiry in AbortError.
  return [error, error instanceof Error ? error.cause : undefined].some((cause) => {
    const failure = cause as NodeJS.ErrnoException | undefined;
    return failure?.name === "TimeoutError" || networkCodes.has(failure?.code ?? "");
  });
}

export async function runNoticeCheck(fetchImpl = fetchNoticePage) {
  const failedSources = new Set<string>();
  let networkFailures = 0;
  const options = (type: NoticeSourceType) => ({
    fetchImpl,
    onSourceError(name: string, error: unknown) {
      failedSources.add(`${type}:${name}`);
      if (isNetworkFailure(error)) networkFailures++;
    },
  });
  const groups = await Promise.all([
    fetchSchoolBoardNotices(schoolBoardAllCategory, { fetchImpl }).catch((error) => {
      options("school").onSourceError(schoolBoardAllCategory.sourceName, error);
      console.error("[notice-check] school batch failed", error);
      return [];
    }),
    fetchMultipleCollegeBoardNotices(enabledCollegeBoardConfigs, options("college")),
    fetchMultipleDepartmentNotices(enabledDepartmentConfigs, options("department")),
    fetchMultipleCenterBoardNotices(enabledCenterBoardConfigs, options("center")),
  ]);

  const fetched = dedupeNotices(groups.flat());
  const sourceCount = 1 + enabledCollegeBoardConfigs.length +
    enabledDepartmentConfigs.length + enabledCenterBoardConfigs.length;
  // A few reachable boards must not mark a widespread outage as a fresh feed.
  if (networkFailures * 2 >= sourceCount) {
    throw new NoticeNetworkOutage(`Network requests failed for ${networkFailures}/${sourceCount} notice sources.`);
  }
  if (!fetched.length) {
    throw new Error("No notices collected. Preserving the previous feed and check time.");
  }

  const previous = failedSources.size ? await loadFeedNotices() : null;
  const retained = previous?.notices.filter((notice) =>
    failedSources.has(`${notice.sourceType}:${notice.sourceName}`),
  ) ?? [];
  if (failedSources.size) {
    console.warn(`::warning::${failedSources.size} sources failed. Retained ${retained.length} previous notices.`);
  }
  const currentNotices = sortNoticesByDate(dedupeNotices([...fetched, ...retained]));
  const storedNotices = await loadStoredNotices();
  const discoveredNotices = sortNoticesByDate(findNewNotices(fetched, storedNotices));
  const allKnownNotices = sortNoticesByDate(dedupeNotices([...currentNotices, ...storedNotices]));
  const checkedAt = new Date().toISOString();
  const newNotices = filterFreshNotices(discoveredNotices, checkedAt);

  await saveNotices(allKnownNotices);
  await saveFeedNotices({ checkedAt, notices: currentNotices });
  await saveRecentHotNotices(allKnownNotices);
  await saveNoticeCheckSnapshot({
    checkedAt,
    totalNoticeCount: currentNotices.length,
  });
  await saveMyAlertsSnapshots(currentNotices, checkedAt);

  if (newNotices.length > 0) {
    console.log(`new notices: ${newNotices.length}`);
    newNotices.forEach((notice) => {
      console.log(`${notice.date} | ${notice.sourceName} | ${notice.title}`);
      console.log(notice.url);
    });
  } else {
    console.log("no new notices");
  }

  try {
    await appendNoticeUpdateSnapshot({
      notices: newNotices,
      newNoticeCount: newNotices.length,
      totalNoticeCount: currentNotices.length,
    });
  } catch (error) {
    console.error("[notice-check] failed to append update snapshot", error);
  }

  if (newNotices.length > 0) {
    try {
      await notifyNewNotices(newNotices);
    } catch (error) {
      console.error("[notice-check] failed to notify new notices", error);
    }
  }

  return {
    currentNotices,
    newNotices,
  };
}
