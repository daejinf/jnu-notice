import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enabledDepartmentConfigs } from "@/features/notices/config/departments";
import { fetchNoticePage, runNoticeCheck } from "@/features/notices/server/runNoticeCheck";
import { loadMyAlertsSnapshot } from "@/features/notices/server/myAlertsSnapshots";
import { loadFeedNotices } from "@/features/notices/server/noticeStorage";
import { writeJsonFile } from "@/features/notices/server/storagePath";
import type { Notice } from "@/types/notice";

async function isolateStorage(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "notice-test-"));
  const env = process.env;
  process.env = { ...env, NOTICE_DATA_DIR: dir, GITHUB_STORAGE_TOKEN: "", DISCORD_WEBHOOK_URL: "" };
  t.after(async () => {
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("a connection timeout gets one retry with a fresh deadline", async (t) => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.ok(init.signal);
    signals.push(init.signal);
    if (signals.length === 1) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    return new Response("", { status: 503 });
  });
  assert.equal((await fetchNoticePage("https://example.org")).status, 503);
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
});

test("a complete outage leaves all snapshots untouched", async (t) => {
  const dir = await isolateStorage(t);
  t.mock.method(console, "error", () => {});
  await writeJsonFile("feed-notices.json", { checkedAt: "previous", notices: [] });
  await assert.rejects(runNoticeCheck(async () => new Response("")), /No notices collected/);
  assert.deepEqual(await readdir(dir), ["feed-notices.json"]);
  assert.equal((await loadFeedNotices())?.checkedAt, "previous");
});

test("retain only failed sources, read local preferences and never re-announce cached rows", async (t) => {
  await isolateStorage(t);
  const department = enabledDepartmentConfigs[0];
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
  const cached: Notice = {
    id: "1", sourceType: "department", sourceName: department.department, title: "Cached", date,
    author: "Test", category: "Test", url: "https://example.org/1", views: 1, isPinned: false,
  };
  await writeJsonFile("feed-notices.json", {
    checkedAt: "previous",
    notices: [cached, { ...cached, sourceType: "school", sourceName: "전남대학교 본부", title: "Expired" }],
  });
  await writeJsonFile("stored-notices.json", []);
  await writeJsonFile("notice-updates.json", []);
  await writeJsonFile("notice-preferences.json", {
    test: { departmentKeys: [department.key], schoolCategoryKeys: [], collegeKeys: [], centerKeys: [] },
  });
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
  t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const { currentNotices, newNotices } = await runNoticeCheck(async (url) => {
    const target = new URL(String(url));
    if (target.host === new URL(department.noticeUrl).host) throw new TypeError("fetch failed");
    if (target.host === "medicine.jnu.ac.kr") {
      return new Response(`<a href="/board/?board=xm_21&amp;post_idx=42">
        <strong class="notice-card-title">Medicine</strong>
        <span class="notice-card-date">${date.replaceAll("-", ".")}</span></a>
        <a href="/board/?board=other&amp;post_idx=11"><strong class="notice-card-title">Other</strong>
        <span class="notice-card-date">${date}</span></a>`);
    }
    if (target.host === "www.jnu.ac.kr" && target.searchParams.get("page") === "1") {
      return new Response(`<table><tr><td>2</td><td><a href="?key=2">Fresh</a></td>
        <td>Test</td><td>${date}</td><td>3</td></tr></table>`);
    }
    return new Response("");
  });
  assert.deepEqual(currentNotices.map(n => n.title).sort(), ["Cached", "Fresh", "Medicine", "Medicine", "Medicine"]);
  assert.deepEqual(newNotices.map(n => n.title).sort(), ["Fresh", "Medicine"]);
  assert.match(warnings.mock.calls[0].arguments[0], /Retained 1 previous/);
  assert.deepEqual((await loadMyAlertsSnapshot("test"))?.notices, [cached]);
  assert.equal(network.mock.callCount(), 0);
});
