"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

/**
 * Deep link support: `/dashboard/leads?open=<id>` opens that record's panel.
 * Reads the `open` param once, fetches the record, hands it to `onOpen` and
 * removes the param from the URL so closing the panel doesn't reopen it.
 */
export function useOpenRecordFromUrl<T>(
  scope: string,
  fetcher: (id: string) => Promise<T>,
  onOpen: (record: T) => void,
  enabled: boolean,
) {
  const [openId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("open"),
  );

  useQuery({
    queryKey: ["open-from-url", scope, openId],
    queryFn: async () => {
      const record = await fetcher(openId!);
      onOpen(record);
      const url = new URL(window.location.href);
      url.searchParams.delete("open");
      window.history.replaceState(null, "", url.pathname + url.search);
      return true;
    },
    enabled: enabled && !!openId,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
}
