import { useEffect, useState } from "react";
import { createFreshness, type Read, track } from "./freshness";

const MAX_AGE_MS = 10 * 60_000;
const MAX_ITEMS = 500;
const OVERDUE_MS = 10_000;
const POSTS_THAT_ONLY_READ = new Set(["/api/captions/check", "/api/captions/preview"]);

type Send = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function createRecentAnswers(now: () => number = Date.now) {
  const changes = createFreshness();
  const held = new Map<string, { read: Read; at: number; value: unknown }>();

  const asChange = async <T>(send: () => Promise<T>): Promise<T> => {
    held.clear();
    return (await track(changes, send)).answer;
  };
  const drop = () => {
    held.clear();
    changes.endWrite(changes.startWrite());
  };

  return {
    asChange,
    drop,
    watch(send: Send): Send {
      return async (input, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const { pathname } = new URL(input instanceof Request ? input.url : input, "http://selects.invalid");
        const reads = method === "GET" || method === "HEAD" || POSTS_THAT_ONLY_READ.has(pathname);
        const response = await (reads ? send(input, init) : asChange(() => send(input, init)));
        if (response.status === 401) drop();
        return response;
      };
    },
    of<T>(screen: string, itemsIn: (value: T) => number) {
      return {
        startRead: () => changes.startRead(),
        keep(read: Read | undefined, value: T) {
          if (read === undefined || !changes.readIsFresh(read)) return;
          if ((held.get(screen)?.read.order ?? 0) > read.order) return;
          if (itemsIn(value) > MAX_ITEMS) held.delete(screen);
          else held.set(screen, { read, at: now(), value });
        },
        last(): T | undefined {
          const entry = held.get(screen);
          if (entry === undefined) return undefined;
          const age = now() - entry.at;
          if (age >= 0 && age <= MAX_AGE_MS) return entry.value as T;
          held.delete(screen);
          return undefined;
        },
      };
    },
  };
}

export const recentAnswers = createRecentAnswers();

export function useOverdue(waiting: boolean): boolean {
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setOverdue(true), OVERDUE_MS);
    return () => {
      clearTimeout(timer);
      setOverdue(false);
    };
  }, [waiting]);
  return waiting && overdue;
}
