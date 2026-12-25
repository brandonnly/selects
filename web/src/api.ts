import { treaty } from "@elysiajs/eden";
import type { App } from "@selects/server";
import { recentAnswers } from "@/lib/recent-answers";

window.addEventListener("pagehide", recentAnswers.drop);

/** Typed client for the Selects API. Types are inferred from the server's routes. */
export const api = treaty<App>(window.location.origin, {
  fetcher: recentAnswers.watch(fetch) as typeof fetch,
}).api;
