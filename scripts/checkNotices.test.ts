import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enabledDepartmentConfigs } from "@/features/notices/config/departments";
import { fetchNoticePage, NoticeNetworkOutage, runNoticeCheck } from "@/features/notices/server/runNoticeCheck";
import { checkWithRecovery } from "./noticeRecovery";
import { loadMyAlertsSnapshot } from "@/features/notices/server/myAlertsSnapshots";
import { loadFeedNotices } from "@/features/notices/server/noticeStorage";
import { requestNoticeRefresh } from "@/features/notices/server/noticeRefresh";
import { getNoticeIdentity } from "@/features/notices/server/noticeIdentity";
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

test("site visits request one collection only when both deployment and main are stale", async (t) => {
  await isolateStorage(t);
  const now = Date.parse("2026-12-29T01:30:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  Object.assign(process.env, {
    VERCEL_ENV: "preview",
    GITHUB_STORAGE_REPOSITORY: "example/notices",
    GITHUB_STORAGE_TOKEN: "test",
  });
  let latest = new Date(now).toISOString();
  const stale = new Date(now - 30 * 60_000).toISOString();
  const calls: string[] = [];
  const network = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    return init.method === "POST" ? new Response(null, { status: 204 }) : Response.json({ checkedAt: latest });
  });
  await requestNoticeRefresh(stale);
  process.env.VERCEL_ENV = "production";
  await requestNoticeRefresh(new Date(now - 30 * 60_000 + 1).toISOString());
  assert.equal(calls.length, 0);
  await requestNoticeRefresh(stale);
  assert.deepEqual(calls, ["https://api.github.com/repos/example/notices/contents/data/notice-check-snapshot.json"]);
  latest = stale;
  t.mock.timers.tick(10 * 60_000);
  await Promise.all([requestNoticeRefresh(stale), requestNoticeRefresh(stale)]);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], "https://api.github.com/repos/example/notices/dispatches");
  const init = network.mock.calls[2].arguments[1];
  assert.ok(init);
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(String(init.body)), { event_type: "notice-feed-stale" });
});

test("school pagination does not re-announce a known article", () => {
  const id = (page: number, key: number) => getNoticeIdentity({
    url: `https://www.jnu.ac.kr/WebApp/web/HOM/COM/Board/board.aspx?boardID=5&bbsMode=view&page=${page}&key=${key}`,
  } as Notice);
  assert.equal(id(1, 71446), id(2, 71446));
  assert.notEqual(id(1, 71446), id(1, 71448));
});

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

test("empty HTML is still a failure and leaves all snapshots untouched", async (t) => {
  const dir = await isolateStorage(t);
  process.env.NOTICE_ATTEMPT = "initial";
  process.env.GITHUB_OUTPUT = join(dir, "output");
  t.mock.method(console, "error", () => {});
  await writeJsonFile("feed-notices.json", { checkedAt: "previous", notices: [] });
  await assert.rejects(checkWithRecovery(() => runNoticeCheck(async () => new Response(""))), /No notices collected/);
  assert.deepEqual(await readdir(dir), ["feed-notices.json"]);
  assert.equal((await loadFeedNotices())?.checkedAt, "previous");
});

test("a reachable school page cannot mask widespread timeouts or advance the feed", async (t) => {
  const dir = await isolateStorage(t);
  process.env.NOTICE_ATTEMPT = "initial";
  process.env.GITHUB_OUTPUT = join(dir, "output");
  t.mock.method(console, "error", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const result = await checkWithRecovery(() => runNoticeCheck(async url => {
    if (new URL(String(url)).hostname === "www.jnu.ac.kr") {
      return new Response(`<table><tr><td>2</td><td><a href="?key=2">Fresh</a></td>
        <td>Test</td><td>2026-12-29</td><td>3</td></tr></table>`);
    }
    if (enabledDepartmentConfigs.some(d => new URL(d.noticeUrl).host === new URL(String(url)).host)) {
      throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    }
    return new Response("");
  }));
  assert.equal(result, "retry");
  assert.match(warnings.mock.calls[0].arguments[0], /fresh runner/);
  assert.deepEqual(await readdir(dir), []);
});

test("all boards time out: CLI requests a fresh runner and exits even with a lingering handle", async (t) => {
  const dir = await isolateStorage(t);
  const output = join(dir, "output");
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", `
    global.fetch = async () => {
      throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    };
    const abort = () => {
      throw new Error("aborted", { cause: new DOMException("deadline", "TimeoutError") });
    };
    require("node:http").request = require("node:https").request = abort;
    // Skip the per-page backoff across 15 batches, keeping the CLI's real exit timer.
    require("node:timers/promises").setTimeout = async () => {};
    require("node:module").syncBuiltinESMExports();
    setInterval(() => {}, 900000);
    require("./scripts/checkNotices.ts");
  `], {
    env: { ...process.env, NOTICE_ATTEMPT: "initial", GITHUB_OUTPUT: output },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr.slice(-1000));
  assert.match(child.stderr, /::warning::.*fresh runner/);
  assert.deepEqual(await readdir(dir), ["output"]);
  assert.equal(await readFile(output, "utf8"), "result=retry\n");
});

test("only a scheduled retry with a recent nonempty feed may skip a network outage", async (t) => {
  const dir = await isolateStorage(t);
  const warnings = t.mock.method(console, "warn", () => {});
  process.env.NOTICE_ATTEMPT = "retry";
  process.env.GITHUB_EVENT_NAME = "schedule";
  const outage = async () => { throw new NoticeNetworkOutage("all timed out"); };
  const recent = { checkedAt: new Date().toISOString(), notices: [{ id: "cached" }] };
  await writeJsonFile("feed-notices.json", recent);
  assert.equal(await checkWithRecovery(outage), "preserved");
  assert.match(warnings.mock.calls[0].arguments[0], /::warning::.*No refresh/);
  assert.deepEqual(await loadFeedNotices(), recent);
  assert.deepEqual(await readdir(dir), ["feed-notices.json"]);
  await assert.rejects(checkWithRecovery(async () => { throw new Error("write failed"); }), /write failed/);
  process.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  await assert.rejects(checkWithRecovery(outage), NoticeNetworkOutage);
  process.env.GITHUB_EVENT_NAME = "schedule";
  for (const invalid of [
    { ...recent, notices: [] },
    { ...recent, checkedAt: "invalid" },
    { ...recent, checkedAt: new Date(Date.now() - 86_400_000).toISOString() },
  ]) {
    await writeJsonFile("feed-notices.json", invalid);
    await assert.rejects(checkWithRecovery(outage), NoticeNetworkOutage);
  }
  assert.equal(await checkWithRecovery(async () => ({ currentNotices: [], newNotices: [] })), "updated");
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
