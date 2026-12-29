"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";

const NoticeVersion = createContext<string | null>(null);

export function useNoticeVersion() {
  return useContext(NoticeVersion);
}

export function NoticeRefresh({ checkedAt, children }: { checkedAt: string | null; children: ReactNode }) {
  const router = useRouter();
  useEffect(() => {
    const controller = new AbortController();
    const check = async () => {
      if (document.hidden) return;
      try {
        const response = await fetch("/api/notice-check", { signal: controller.signal });
        if (!response.ok) return;
        const latest = await response.json();
        if (Date.parse(latest.checkedAt) > (Date.parse(checkedAt ?? "") || 0)) {
          router.refresh();
        }
      } catch {
        // Keep the current list while offline and retry on the next visible check.
      }
    };

    void check();
    const timer = window.setInterval(check, 60_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [checkedAt, router]);

  return <NoticeVersion.Provider value={checkedAt}>{children}</NoticeVersion.Provider>;
}
