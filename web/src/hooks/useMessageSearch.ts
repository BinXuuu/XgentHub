import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { MessageSearchHit } from "../api/types";

const DEBOUNCE_MS = 250;

/**
 * 列表顶上的查找框：除了标题，再到消息正文里查一遍。
 * 停止输入 250 毫秒后才去问服务端；revision 变了（比如有新消息）会重新查。
 */
export function useMessageSearch(scope: "tasks" | "chats", keyword: string, revision: string) {
  const [hits, setHits] = useState<Map<string, MessageSearchHit>>(() => new Map());
  const [searching, setSearching] = useState(false);
  const query = keyword.trim();

  useEffect(() => {
    if (!query) {
      setHits(new Map());
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      const request = scope === "tasks" ? api.searchTaskMessages(query) : api.searchChatMessages(query);
      request
        .then((list) => {
          if (!cancelled) setHits(new Map(list.map((hit) => [hit.id, hit])));
        })
        .catch(() => {
          // 查不到正文就只按标题筛，不打断用户。
          if (!cancelled) setHits(new Map());
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scope, query, revision]);

  return { hits, searching: Boolean(query) && searching };
}
