import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { RING_EVENT } from "./IncomingCall";
import { DIAL_ACK_EVENT } from "../remoteDial";

/**
 * Keeps the dashboard / Windows app in step with the phone: the server sends a small
 * "something changed" notice (no data) over /api/events, and we refetch whatever is on
 * screen. EventSource reconnects by itself; after a reconnect we refetch everything,
 * since changes may have been missed while offline.
 */
export function LiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let connectedOnce = false;
    // Several notices often arrive together (outcome + contact + follow-up): refetch once.
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void qc.invalidateQueries({ refetchType: "active" }), 300);
    };
    // The browser reconnects by itself after a network drop, but gives up for good when the server answers with an
    // error (a 502 during a deploy, 429). The page then stayed deaf until reloaded: calls waited 6 s and went to
    // Phone Link, the call bar never changed. So a closed stream is opened again, with a growing pause.
    let es: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let wait = 2000;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      es = new EventSource("/api/events");
      es.addEventListener("ready", () => {
        wait = 2000;
        if (connectedOnce) refresh();
        connectedOnce = true;
      });
      es.addEventListener("change", refresh);
      // The rep's phone is ringing / answered / done: the caller card (IncomingCall) shows who it is.
      es.addEventListener("ringing", (e) => {
        try {
          window.dispatchEvent(new CustomEvent(RING_EVENT, { detail: JSON.parse((e as MessageEvent<string>).data) }));
        } catch {
          /* ignore malformed */
        }
      });
      // The rep's phone answered a "dial this" request from this laptop (see dialer.tsx).
      es.addEventListener("dialack", (e) => {
        try {
          window.dispatchEvent(new CustomEvent(DIAL_ACK_EVENT, { detail: JSON.parse((e as MessageEvent<string>).data) }));
        } catch {
          /* ignore malformed */
        }
      });
      es.onerror = () => {
        if (!es || es.readyState !== EventSource.CLOSED) return; // still retrying by itself
        es.close();
        clearTimeout(retry);
        retry = setTimeout(connect, wait);
        wait = Math.min(wait * 2, 60_000);
      };
    };
    connect();
    // Back from sleep / another tab: catch up straight away.
    const onVisible = () => {
      if (document.visibilityState !== "visible" || es?.readyState === EventSource.OPEN) return;
      refresh();
      if (es?.readyState === EventSource.CLOSED) {
        clearTimeout(retry);
        connect();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retry);
      es?.close();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [qc]);
  return null;
}
