import { useEffect, useState } from "react";
import { AGENT_ORDER_CHANGED, AGENT_ORDER_KEY, persistAgentOrder, readAgentOrder } from "../utils/agentOrder";

export function useAgentOrder() {
  const [order, setOrder] = useState(readAgentOrder);
  useEffect(() => {
    const changed = (event: Event) => {
      const next = (event as CustomEvent<unknown>).detail;
      setOrder(Array.isArray(next) && next.every(id => typeof id === "string") ? [...next] : readAgentOrder());
    };
    const stored = (event: StorageEvent) => { if (event.key === AGENT_ORDER_KEY || event.key === null) setOrder(readAgentOrder()); };
    window.addEventListener(AGENT_ORDER_CHANGED, changed);
    window.addEventListener("storage", stored);
    return () => { window.removeEventListener(AGENT_ORDER_CHANGED, changed); window.removeEventListener("storage", stored); };
  }, []);
  const update = (next: string[]) => { setOrder(next); persistAgentOrder(next); };
  return [order, update] as const;
}
