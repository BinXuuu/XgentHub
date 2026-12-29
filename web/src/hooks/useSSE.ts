import { useEffect, useRef } from "react";
import { subscribeStream } from "../utils/sharedStream";

/**
 * 订阅一个 SSE 端点，收到 `eventName` 事件时调用 onEvent(data)。几个地方订阅同一个地址时共用一条连接。
 *
 * 断线期间推送的事件不会补发，所以重新连上时调用 onReconnect，让页面把数据整体重新拉一遍（数据库里的状态才是准的）。
 */
export function useSSE<T = any>(url: string | null, eventName: string, onEvent: (data: T) => void, onReconnect?: () => void) {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const reconnectRef = useRef(onReconnect);
  reconnectRef.current = onReconnect;

  useEffect(() => {
    if (!url) return;
    return subscribeStream(
      url,
      eventName,
      (data) => handlerRef.current(data as T),
      () => reconnectRef.current?.()
    );
  }, [url, eventName]);
}
