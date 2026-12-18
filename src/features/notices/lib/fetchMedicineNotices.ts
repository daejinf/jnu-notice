import { load } from "cheerio";
import type { CollegeBoardConfig } from "@/features/notices/config/collegeBoards";
import type { DepartmentConfig } from "@/features/notices/config/departments";
import type { Notice } from "@/types/notice";

// The full board requires permission. Only the latest cards are public on the homepage.
export async function fetchMedicineNotices(
  source: DepartmentConfig | CollegeBoardConfig,
  fetchImpl: typeof fetch,
) {
  const home = "noticeUrl" in source ? source.noticeUrl : source.listUrl;
  const response = await fetchImpl(home, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`Medicine homepage request failed: ${response.status}`);

  const $ = load(await response.text());
  const notices: Notice[] = [];
  $('a[href*="post_idx="]').each((_, element) => {
    const card = $(element);
    const url = new URL(card.attr("href")!, home);
    const id = url.searchParams.get("post_idx");
    if (!id || url.origin !== new URL(home).origin || url.searchParams.get("board") !== "xm_21") return;
    const title = card.find(".notice-card-title").text().replace(/\s+/g, " ").trim();
    const date = card.find(".notice-card-date").text().trim().replaceAll(".", "-");
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;

    notices.push({
      id, title, date, url: url.href,
      sourceType: "department" in source ? "department" : "college",
      sourceName: "department" in source ? source.department : source.sourceName,
      author: "의과대학",
      category: "공지사항",
      views: 0,
      isPinned: false,
    });
  });
  if (!notices.length) throw new Error("No public medicine notice cards found");
  return notices;
}
