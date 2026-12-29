import { after, NextResponse } from "next/server";
import { loadNoticeCheckSnapshot } from "@/features/notices/server/noticeCheckSnapshot";
import { requestNoticeRefresh } from "@/features/notices/server/noticeRefresh";

export const dynamic = "force-dynamic";

export async function GET() {
  const snapshot = await loadNoticeCheckSnapshot();
  after(() => requestNoticeRefresh(snapshot?.checkedAt));
  return NextResponse.json(
    { checkedAt: snapshot?.checkedAt ?? null },
    { headers: { "Cache-Control": "public, max-age=0, s-maxage=60" } },
  );
}
