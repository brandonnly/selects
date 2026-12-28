import { treaty } from "@elysiajs/eden";
import type { App } from "@selects/server";
import { recentAnswers } from "@/lib/recent-answers";
import { keepUnchanged } from "@/lib/unchanged";

window.addEventListener("pagehide", recentAnswers.drop);

/** Typed client for the Selects API. Types are inferred from the server's routes. */
export const api = treaty<App>(window.location.origin, {
  // Otherwise a caption that reads as a date arrives as a Date, which React cannot draw.
  parseDate: false,
  fetcher: recentAnswers.watch((...request) => fetch(...request)) as typeof fetch,
  onResponse: keepUnchanged("/api/queue"),
}).api;
