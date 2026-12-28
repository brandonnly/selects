import type { PrivacyZone, Rejection, Select } from "@selects/server";
import { FolderInput, LayoutGrid, Map as MapIcon, Upload } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api";
import { LazyLibraryMap } from "@/components/lazy-library-map";
import { SelectDetails } from "@/components/select-details";
import { SelectGrid } from "@/components/select-grid";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { dropWhenGone } from "@/lib/image";
import { isBehind, type Listed, withUpload } from "@/lib/library";
import { pollWhileVisible } from "@/lib/polling";
import { recentAnswers, useOverdue } from "@/lib/recent-answers";
import { createResender } from "@/lib/resend";
import {
  ACCEPTED_FILES,
  type AskKnown,
  createBatches,
  type UploadResponse,
  uploadFile,
  uploadUnlessKnown,
} from "@/lib/upload";
import { cn } from "@/lib/utils";
import { Screen } from "./screen";

type UploadItem = {
  key: number;
  name: string;
  progress: number;
  state: "waiting" | "uploading" | "reading" | "disconnected" | "done";
  lostConnection?: true;
  result?: UploadResponse;
};

const WAITING_FOR_CONNECTION = "Waiting for the connection";

/** Uploads run this many at a time. */
const PARALLEL_UPLOADS = 2;
const INBOX_POLL_MS = 10_000;

let nextUploadKey = 0;

const NOTHING_LISTED: Listed = { selects: undefined, rejections: [] };
const lastLibrary = recentAnswers.of<{ listed: Listed; zones: PrivacyZone[] }>(
  "library",
  ({ listed }) => (listed.selects?.length ?? 0) + listed.rejections.length,
);

export function LibraryScreen() {
  const [kept] = useState(lastLibrary.last);
  const [listed, setListed] = useState<Listed>(kept?.listed ?? NOTHING_LISTED);
  const { selects, rejections } = listed;
  const [loadError, setLoadError] = useState(false);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [alreadyPosted, setAlreadyPosted] = useState(false);
  const [scan, setScan] = useState<{ state: "idle" | "scanning" } | { state: "done"; message: string }>({
    state: "idle",
  });
  const [open, setOpen] = useState<Select | undefined>();
  const [view, setView] = useState<"grid" | "map">("grid");
  const [zones, setZones] = useState<PrivacyZone[]>(kept?.zones ?? []);
  const fileInput = useRef<HTMLInputElement>(null);
  const [runBatch] = useState(() => createBatches(PARALLEL_UPLOADS));
  const overdue = useOverdue(listed === kept?.listed && !loadError);
  const refreshTurn = useRef(0);
  const refreshing = useRef<number>(undefined);
  /** What uploads answered since the newest refresh began, which its answer may not have. */
  const answered = useRef<UploadResponse[]>([]);

  const refresh = useCallback(async () => {
    // Only the newest answer is shown: an older one arriving late would drop what was added since.
    const turn = ++refreshTurn.current;
    refreshing.current = turn;
    answered.current = [];
    const read = lastLibrary.startRead();
    try {
      const [library, rejected, privacyZones] = await Promise.all([
        api.selects.get(),
        api.rejections.get(),
        api.zones.get(),
      ]);
      if (turn !== refreshTurn.current) return;
      if (library.data && rejected.data && privacyZones.data) {
        lastLibrary.keep(read, {
          listed: { selects: library.data, rejections: rejected.data },
          zones: privacyZones.data,
        });
      }
      const since = answered.current;
      setListed((shown) => {
        const listed = library.status === 401 && shown === kept?.listed ? NOTHING_LISTED : shown;
        return since.reduce(withUpload, {
          selects: library.data ?? listed.selects,
          rejections: rejected.data ?? listed.rejections,
        });
      });
      if (privacyZones.data) setZones(privacyZones.data);
      setLoadError(library.error !== null || rejected.error !== null || privacyZones.error !== null);
    } catch {
      if (turn === refreshTurn.current) setLoadError(true);
    } finally {
      if (refreshing.current === turn) refreshing.current = undefined;
    }
  }, [kept]);

  useEffect(() => {
    void refresh();
    // The inbox fills on its own; catch up whenever the app comes back into view.
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  const shown = useRef<Listed>({ selects, rejections });
  shown.current = { selects, rejections };
  useEffect(
    () =>
      pollWhileVisible(async () => {
        const answer = await api.library.newest.get().catch(() => undefined);
        // Another refresh would take the place of one under way, which on a slow connection never ends.
        if (refreshing.current !== undefined) return;
        if (answer?.data && isBehind(shown.current, answer.data)) void refresh();
      }, INBOX_POLL_MS),
    [refresh],
  );

  const update = (key: number, change: Partial<UploadItem>) =>
    setUploads((items) => items.map((item) => (item.key === key ? { ...item, ...change } : item)));

  const startUploads = async (files: File[]) => {
    const batch = files.map((file) => ({ file, key: nextUploadKey++ }));
    setUploads((items) => [
      ...items,
      ...batch.map(({ file, key }) => ({ key, name: file.name, progress: 0, state: "waiting" as const })),
    ]);
    const resend = createResender();
    const markPosted = alreadyPosted;
    const listed = selects ?? [];
    const ask: AskKnown = async (sha256, signal) =>
      (await api.uploads.known.post({ sha256, alreadyPosted: markPosted }, { fetch: { signal } })).data;
    await runBatch(
      batch,
      async ({ file, key }) => {
        update(key, { state: "uploading" });
        const result = await resend(
          file,
          () =>
            uploadUnlessKnown(file, {
              listed,
              ask,
              send: (signal) =>
                uploadFile(file, {
                  alreadyPosted: markPosted,
                  onProgress: (progress) =>
                    update(key, { progress, state: progress >= 1 ? "reading" : "uploading" }),
                  signal,
                }),
            }),
          () => update(key, { state: "disconnected", lostConnection: true, progress: 0 }),
        );
        update(key, { state: "done", progress: 1, result });
        answered.current.push(result);
        setListed((listed) => withUpload(listed, result));
      },
      // The answers are on screen; this settles the rest, such as a select a duplicate marked.
      () => void refresh(),
    );
  };

  const scanInbox = async () => {
    setScan({ state: "scanning" });
    let message = "Couldn't scan the inbox.";
    try {
      const { data } = await api.inbox.scan.post();
      if (data) message = `Inbox scanned: ${data.added} added, ${data.rejected} rejected.`;
    } catch {
      // The message already says it failed.
    }
    setScan({ state: "done", message });
    await refresh();
  };

  const grid = useMemo(
    () => (
      <SelectGrid
        selects={selects ?? []}
        className="grid-cols-3 gap-1 sm:grid-cols-4 lg:grid-cols-5 lg:gap-2"
      >
        {(select) => <SelectTile select={select} onOpen={setOpen} />}
      </SelectGrid>
    ),
    [selects],
  );

  const finished = uploads.filter((item) => item.state === "done");

  return (
    <Screen
      title="Library"
      actions={
        <Button onClick={() => fileInput.current?.click()}>
          <Upload aria-hidden className="size-4" />
          Upload photos
        </Button>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-y py-1">
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={ACCEPTED_FILES}
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length > 0) void startUploads(files);
          }}
        />
        <label htmlFor="toggle-library" className="flex items-center gap-3 text-sm">
          <Switch
            id="toggle-library"
            checked={alreadyPosted}
            onCheckedChange={(checked) => setAlreadyPosted(checked)}
          />
          Mark new uploads as already posted
        </label>
        <Button
          variant="ghost"
          className="-mr-3"
          size="sm"
          onClick={scanInbox}
          disabled={scan.state === "scanning"}
        >
          <FolderInput aria-hidden className="size-4" />
          {scan.state === "scanning" ? "Scanning…" : "Scan inbox"}
        </Button>
        {scan.state === "done" && (
          <p role="status" className="text-sm text-muted-foreground">
            {scan.message}
          </p>
        )}
      </div>

      {uploads.length > 0 && (
        <section aria-labelledby="uploads" className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h2 id="uploads" className="text-sm font-medium text-muted-foreground">
              Uploads
            </h2>
            {finished.length === uploads.length && (
              <Button variant="ghost" size="sm" onClick={() => setUploads([])}>
                Clear
              </Button>
            )}
          </div>
          <p role="status" className="sr-only">
            {uploads.some(({ state, lostConnection }) => lostConnection && state !== "done") &&
              WAITING_FOR_CONNECTION}
          </p>
          <ul className="flex flex-col divide-y border-t">
            {uploads.map((item) => (
              <UploadRow key={item.key} item={item} />
            ))}
          </ul>
        </section>
      )}

      {rejections.length > 0 && (
        <section aria-labelledby="rejected" className="flex flex-col gap-2">
          <h2 id="rejected" className="section-title text-destructive">
            Not added
          </h2>
          <ul className="flex flex-col divide-y border-t">
            {rejections.map((rejection) => (
              <RejectionRow key={rejection.id} rejection={rejection} onChange={refresh} />
            ))}
          </ul>
        </section>
      )}

      <Tabs
        className="flex min-w-0 flex-col gap-3"
        value={view}
        onValueChange={(value) => setView(value === "map" ? "map" : "grid")}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="selects" className="eyebrow">
            {selects === undefined
              ? "Selects"
              : `${selects.length} ${selects.length === 1 ? "select" : "selects"}`}
          </h2>
          <TabsList aria-label="Show selects as">
            <TabsTrigger value="grid">
              <LayoutGrid aria-hidden className="size-4" />
              Grid
            </TabsTrigger>
            <TabsTrigger value="map">
              <MapIcon aria-hidden className="size-4" />
              Map
            </TabsTrigger>
          </TabsList>
        </div>
        {(loadError || overdue) && <p className="text-sm text-destructive">Can't reach the server.</p>}
        {selects?.length === 0 && (
          <p className="bg-muted px-6 py-16 text-center text-sm text-muted-foreground">
            No selects yet. Upload photos, or drop them in the <code>inbox</code> folder of the data folder.
          </p>
        )}
        <TabsContent value="map">
          {selects !== undefined && selects.length > 0 && (
            <LazyLibraryMap selects={selects} zones={zones} onOpen={setOpen} />
          )}
        </TabsContent>
        <TabsContent value="grid" forceMount className="data-[state=inactive]:hidden">
          {grid}
        </TabsContent>
      </Tabs>

      <SelectDetails
        select={open}
        onClose={() => setOpen(undefined)}
        onDeleted={() => {
          setOpen(undefined);
          void refresh();
        }}
        onChanged={() => void refresh()}
      />
    </Screen>
  );
}

const SelectTile = memo(function SelectTile({
  select,
  onOpen,
}: {
  select: Select;
  onOpen: (select: Select) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(select)}
      className="group relative block aspect-[4/5] w-full overflow-hidden bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <img
        ref={dropWhenGone}
        src={`/api/selects/${select.id}/thumbnail`}
        alt={select.fileName}
        loading="lazy"
        className="size-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-105"
      />
      {(select.alreadyPosted || select.post !== null) && (
        <span className="absolute bottom-1 left-1 max-w-[calc(100%-0.5rem)] bg-background/95 px-1 py-0.5 text-[11px] font-medium text-foreground">
          {select.alreadyPosted
            ? "Already posted"
            : select.post === "published"
              ? "Posted"
              : select.post === "unconfirmed"
                ? "Needs checking"
                : "Posting"}
        </span>
      )}
    </button>
  );
});

const UploadRow = memo(function UploadRow({ item }: { item: UploadItem }) {
  const { text, tone } = uploadStatus(item);
  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium">{item.name}</span>
        {item.state !== "done" && (
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {Math.round(item.progress * 100)}%
          </span>
        )}
      </div>
      {item.state !== "done" && (
        <div
          role="progressbar"
          aria-label={`${text} ${item.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(item.progress * 100)}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full bg-primary transition-transform"
            style={{ transform: `translateX(${(item.progress - 1) * 100}%)` }}
          />
        </div>
      )}
      <p
        className={cn(
          "text-xs",
          tone === "error" ? "text-destructive" : tone === "ok" ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {text}
      </p>
    </li>
  );
});

function uploadStatus(item: UploadItem): { text: string; tone: "muted" | "ok" | "error" } {
  switch (item.state) {
    case "waiting":
      return { text: "Waiting", tone: "muted" };
    case "uploading":
      return { text: "Uploading", tone: "muted" };
    case "reading":
      return { text: "Reading the file", tone: "muted" };
    case "disconnected":
      return { text: WAITING_FOR_CONNECTION, tone: "muted" };
    case "done":
      break;
  }
  const result = item.result;
  if (result === undefined) return { text: "", tone: "muted" };
  switch (result.status) {
    case "added":
      return { text: result.select.alreadyPosted ? "Added, marked as already posted" : "Added", tone: "ok" };
    case "reexport":
      return { text: `Held for review. ${result.rejection.message}`, tone: "muted" };
    default:
      return { text: `Not added. ${result.message}`, tone: "error" };
  }
}

function RejectionRow({ rejection, onChange }: { rejection: Rejection; onChange: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const act = async (action: () => Promise<{ error: { status: unknown } | null }>) => {
    setBusy(true);
    setError(undefined);
    try {
      const { error: failed } = await action();
      // A 409 or 410 changes or removes this row on refresh, which says why by itself.
      if (failed && failed.status !== 409 && failed.status !== 410) setError("That didn't work. Try again.");
      await onChange();
    } catch {
      setError("That didn't work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex flex-col gap-2 px-3 py-2.5 text-sm">
      <div className="flex flex-col gap-0.5">
        <span className="min-w-0 truncate font-medium">{rejection.fileName}</span>
        <span className="text-muted-foreground">
          {rejection.source === "inbox" ? "From the inbox. " : "Uploaded. "}
          {rejection.message}
        </span>
        {rejection.source === "inbox" && (
          <span className="text-xs text-muted-foreground">
            The file is in the inbox's <code>rejected</code> folder.
          </span>
        )}
        {error && <span className="text-destructive">{error}</span>}
      </div>
      <div className="flex gap-2">
        {rejection.canAccept && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => act(() => api.rejections({ id: rejection.id }).accept.post())}
          >
            Add anyway
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => act(() => api.rejections({ id: rejection.id }).delete())}
        >
          {rejection.source === "upload" ? "Discard" : "Dismiss"}
        </Button>
      </div>
    </li>
  );
}
