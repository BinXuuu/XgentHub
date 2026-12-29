// 实时推送（SSE）的连接，同一个地址大家共用一条。不依赖 React，测试在 server/test/sharedStream.test.ts。
//
// 为什么要共用：浏览器对一个网站最多同时开 6 条连接，多开的标签页也算在一起；而且它估计网速慢的时候，
// 有三条长期占着的连接就会把图片压住，最多压 20 秒，图片墙刚打开时是一片空白。

const FIRST_RETRY_MS = 3000;
const MAX_RETRY_MS = 30000;

interface Subscriber {
  eventName: string;
  listener: (event: MessageEvent) => void;
  onReconnect: () => void;
}

interface Stream {
  source: EventSource | null;
  subscribers: Set<Subscriber>;
  openedOnce: boolean;
  retryDelay: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const streams = new Map<string, Stream>();

function connect(url: string, stream: Stream) {
  const source = new EventSource(url, { withCredentials: true });
  stream.source = source;
  for (const { eventName, listener } of stream.subscribers) source.addEventListener(eventName, listener);
  source.onopen = () => {
    stream.retryDelay = FIRST_RETRY_MS;
    if (stream.openedOnce) for (const subscriber of [...stream.subscribers]) subscriber.onReconnect();
    stream.openedOnce = true;
  };
  source.onerror = () => {
    // 网络断开时浏览器自己会重连；收到错误响应（服务重启期间）它会直接放弃，隔几秒由这里重建
    if (source.readyState !== EventSource.CLOSED || stream.retryTimer !== null) return;
    const delay = stream.retryDelay;
    stream.retryDelay = Math.min(delay * 2, MAX_RETRY_MS);
    stream.retryTimer = setTimeout(() => {
      stream.retryTimer = null;
      connect(url, stream);
    }, delay);
  };
}

/** 订阅一个地址上的一种事件，返回取消订阅的函数。最后一个取消后连接才断开。 */
export function subscribeStream(url: string, eventName: string, onEvent: (data: unknown) => void, onReconnect: () => void): () => void {
  const subscriber: Subscriber = {
    eventName,
    listener: (event) => {
      try {
        onEvent(JSON.parse(event.data));
      } catch {
        // 忽略无法解析的消息
      }
    },
    onReconnect,
  };
  let stream = streams.get(url);
  if (stream) {
    stream.subscribers.add(subscriber);
    stream.source?.addEventListener(eventName, subscriber.listener);
  } else {
    stream = { source: null, subscribers: new Set([subscriber]), openedOnce: false, retryDelay: FIRST_RETRY_MS, retryTimer: null };
    streams.set(url, stream);
    connect(url, stream);
  }
  const joined = stream;
  return () => {
    joined.subscribers.delete(subscriber);
    joined.source?.removeEventListener(eventName, subscriber.listener);
    if (joined.subscribers.size > 0) return;
    if (joined.retryTimer !== null) clearTimeout(joined.retryTimer);
    joined.source?.close();
    if (streams.get(url) === joined) streams.delete(url);
  };
}
