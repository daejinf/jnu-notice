import { enabledCenterBoardConfigs } from "@/features/notices/config/centerBoards";
import { parseCenterHtml } from "@/features/notices/lib/fetchCenterBoardNotices";

export const preferredRegion = "icn1";
export const dynamic = "force-dynamic";

// Fixed public board only. GitHub runners sometimes time out reaching this host.
export async function GET() {
  const board = enabledCenterBoardConfigs.find(center => center.engine === "juice-main");
  if (!board) return new Response(null, { status: 404 });
  try {
    const response = await fetch(board.listUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Board HTTP ${response.status}`);
    const rows = parseCenterHtml(await response.text(), board);
    if (!rows.length) throw new Error("Empty juice-semi board");
    return Response.json(rows, {
      headers: { "Cache-Control": "public, max-age=0, s-maxage=600" },
    });
  } catch (error) {
    console.warn("[juice-semi] Collection failed", error);
    return new Response(null, { status: 502 });
  }
}
