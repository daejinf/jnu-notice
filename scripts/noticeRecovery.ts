import { loadFeedNotices } from "@/features/notices/server/noticeStorage";
import { NoticeNetworkOutage, runNoticeCheck } from "@/features/notices/server/runNoticeCheck";

const MAX_FEED_AGE_MS = 24 * 60 * 60 * 1000;

export async function checkWithRecovery(check = runNoticeCheck) {
  try {
    await check();
    return "updated";
  } catch (error) {
    if (!(error instanceof NoticeNetworkOutage)) throw error;
    const { NOTICE_ATTEMPT, GITHUB_EVENT_NAME, GITHUB_OUTPUT } = process.env;
    if (NOTICE_ATTEMPT === "initial" && GITHUB_OUTPUT) {
      console.warn(`::warning::${error.message} Retrying on a fresh runner.`);
      return "retry";
    }

    // A manual run or deployment must still report that it could not verify the boards.
    if (NOTICE_ATTEMPT !== "retry" || GITHUB_EVENT_NAME !== "schedule") throw error;
    const feed = await loadFeedNotices();
    if (!feed || !Array.isArray(feed.notices) || !feed.notices.length) throw error;
    const age = Date.now() - Date.parse(feed.checkedAt);
    if (!(age >= 0 && age < MAX_FEED_AGE_MS)) throw error;

    console.warn(`::warning::${error.message} No refresh. Keeping ${feed.notices.length} notices from ${new Date(feed.checkedAt).toISOString()}.`);
    return "preserved";
  }
}
