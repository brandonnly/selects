import type { GalleryPost, GalleryView, Post } from "@selects/server";
import { ExternalLink } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api";
import { Button } from "@/components/ui/button";
import { problemsIn } from "@/lib/autosave";
import { describeGallery, galleryPolling, postName } from "@/lib/gallery";
import { pollWhileVisible, untilNextPoll } from "@/lib/polling";
import { dateTimeFormat, describePost, nextChangeAt } from "@/lib/posts";
import { recentAnswers, useOverdue } from "@/lib/recent-answers";
import { cn } from "@/lib/utils";
import { Screen } from "./screen";

/** How often the list is checked again while a post is being published or its retry is due. */
const POLL_MS = 3000;

type Loaded = { posts: Post[]; dryRuns: Post[]; gallery: GalleryView | undefined };

const lastPosted = recentAnswers.of<Loaded>("posted", ({ posts, dryRuns }) => posts.length + dryRuns.length);

export function PostedScreen() {
  const [kept] = useState(lastPosted.last);
  const [loaded, setLoaded] = useState(kept);
  const [loadError, setLoadError] = useState(false);
  const [galleryError, setGalleryError] = useState(false);

  const waiting = kept !== undefined && loaded === kept && !loadError;
  const overdue = useOverdue(waiting);

  // Only the newest load asked for is shown, so a slow poll never undoes what came after it.
  const turn = useRef(0);
  const load = useCallback(async () => {
    const mine = ++turn.current;
    const read = lastPosted.startRead();
    try {
      const [posts, gallery] = await Promise.all([api.posts.get(), api.gallery.get()]);
      if (mine !== turn.current) return;
      if (posts.data && gallery.data) lastPosted.keep(read, { ...posts.data, gallery: gallery.data });
      if (posts.status === 401) setLoaded((shown) => (shown === kept ? undefined : shown));
      // Gallery states that could not be loaded keep the last ones known, and say so.
      if (posts.data)
        setLoaded((before) => ({ ...posts.data, gallery: gallery.data ?? before?.gallery ?? undefined }));
      setLoadError(posts.error !== null);
      setGalleryError(gallery.error !== null || !gallery.data);
    } catch {
      if (mine === turn.current) setLoadError(true);
    }
  }, [kept]);

  useEffect(() => {
    void load();
  }, [load]);

  const unconfirmed = loaded?.posts.some((post) => post.state === "unconfirmed") ?? false;
  // Gallery writes and removals finish in the background, and are retried while they fail.
  const gallery = galleryPolling(
    loaded?.gallery?.posts ?? [],
    loaded?.gallery?.availability.available ?? true,
  );
  // When something shown can next change: now, at the next attempt, or at no known time.
  const dueAt = waiting
    ? undefined
    : gallery === "soon"
      ? 0
      : (nextChangeAt(loaded?.posts ?? []) ??
        // Selects checks an unconfirmed post with Instagram every few minutes. A failed gallery
        // request is asked again, so what is shown does not stay stale.
        (unconfirmed || gallery === "later" || galleryError ? Number.POSITIVE_INFINITY : undefined));
  const galleryById = useMemo(
    () => new Map(loaded?.gallery?.posts.map((entry) => [entry.postId, entry])),
    [loaded?.gallery],
  );
  // Even with nothing to poll for, a return loads: a scheduled post may have gone out meanwhile.
  useEffect(() => pollWhileVisible(load, () => untilNextPoll(dueAt, POLL_MS)), [dueAt, load]);

  // Made on every render, never kept: it holds the timezone it was made in, and a phone travels.
  // A return to the app renders again, so the dates follow it.
  const dates = dateTimeFormat();

  return (
    <Screen
      title="Posted"
      actions={
        loaded && loaded.dryRuns.length > 0 ? (
          <a
            className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
            href="#dry-runs"
          >
            Dry runs ({loaded.dryRuns.length}) ↓
          </a>
        ) : undefined
      }
    >
      {(loadError || overdue) && <p className="text-sm text-destructive">Can't reach the server.</p>}
      {!loadError && !overdue && galleryError && (
        <p className="text-sm text-destructive">Couldn't load where posts stand in the gallery.</p>
      )}
      <section aria-labelledby="posts" className="flex flex-col gap-3">
        <h2 id="posts" className="eyebrow text-muted-foreground">
          {loaded === undefined
            ? "Posts"
            : `${loaded.posts.length} ${loaded.posts.length === 1 ? "post" : "posts"}`}
        </h2>
        {loaded?.posts.length === 0 && (
          <p className="bg-muted px-6 py-16 text-center text-sm text-muted-foreground">
            Nothing posted yet. Open a select in the Library and choose Post now.
          </p>
        )}
        <ul className="flex flex-col divide-y border-t">
          {loaded?.posts.map((post) => (
            <PostRow
              key={post.id}
              post={post}
              dates={dates}
              gallery={galleryById.get(post.id)}
              mode={loaded.gallery?.mode}
              onChange={load}
            />
          ))}
        </ul>
      </section>

      {loaded !== undefined && loaded.dryRuns.length > 0 && (
        <section aria-labelledby="dry-runs" className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 id="dry-runs" className="section-title">
              Dry runs
            </h2>
            <p className="text-xs text-muted-foreground">
              What each post would have sent. Nothing was uploaded or posted. The latest 20 are kept.
            </p>
          </div>
          <ul className="flex flex-col divide-y border-t">
            {loaded.dryRuns.map((post) => (
              <DryRunRow key={post.id} post={post} dates={dates} />
            ))}
          </ul>
        </section>
      )}
    </Screen>
  );
}

function PostRow({
  post,
  dates,
  gallery,
  mode,
  onChange,
}: {
  post: Post;
  dates: Intl.DateTimeFormat;
  gallery: GalleryPost | undefined;
  mode: GalleryPost["mode"] | undefined;
  onChange: () => Promise<void>;
}) {
  const { label, detail } = describePost(post);
  const [selectId] = post.selectIds;
  const date = dates.format(post.publishedAt ?? post.createdAt);
  return (
    <li className="grid grid-cols-[27%_1fr] items-start gap-4 py-5 md:grid-cols-[10rem_1fr] md:gap-10 md:py-7">
      <Thumbnail selectId={selectId} alt={post.altText} />
      <div className="flex min-w-0 flex-1 flex-col gap-3 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span
            className={cn(
              "section-title",
              (post.state === "failed" || post.state === "unconfirmed") && "text-destructive",
            )}
          >
            {label}
          </span>
          <span className="flex flex-wrap items-baseline gap-2 font-mono text-xs text-muted-foreground">
            {post.mode === "fake" && post.state !== "published" && (
              <span className="font-medium">Fake mode</span>
            )}
            {date}
          </span>
        </div>
        <p className="whitespace-pre-line break-words leading-relaxed">{post.caption}</p>
        {detail && (
          <p
            className={cn(
              "text-xs",
              post.state === "failed" || post.state === "unconfirmed"
                ? "text-destructive"
                : "text-muted-foreground",
            )}
          >
            {detail}
          </p>
        )}
        {post.permalink !== null && post.mode !== "fake" && (
          <a
            href={post.permalink}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center gap-1 self-start underline underline-offset-4"
          >
            Open on Instagram
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        )}
        {post.state === "unconfirmed" && <Resolve post={post} onResolved={onChange} />}
        {gallery !== undefined && mode !== undefined && (
          <GalleryState entry={gallery} mode={mode} name={postName(date, post.caption)} onChange={onChange} />
        )}
      </div>
    </li>
  );
}

/** Where a post stands in the public gallery, and "Remove from gallery". */
function GalleryState({
  entry,
  mode,
  name,
  onChange,
}: {
  entry: GalleryPost;
  mode: GalleryPost["mode"];
  /** Which post this is, for a screen reader: its time and the start of its caption. */
  name: string;
  onChange: () => Promise<void>;
}) {
  const { label, detail, removable } = describeGallery(entry, mode);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[] | undefined>();
  const confirmation = useRef<HTMLFieldSetElement>(null);
  const ask = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  // Focus follows the confirmation that replaces the button, and back again when it is kept.
  useEffect(() => {
    if (confirming) confirmation.current?.focus();
    else if (returnFocus.current) ask.current?.focus();
    returnFocus.current = false;
  }, [confirming]);
  const keep = () => {
    returnFocus.current = true;
    setConfirming(false);
  };

  const remove = async () => {
    setBusy(true);
    setProblems(undefined);
    try {
      const { error } = await api.gallery.posts({ id: entry.postId }).delete();
      if (error) {
        setProblems(problemsIn(error.value));
        return;
      }
      setConfirming(false);
      // At once: the removal finishes in the background, and the screen checks again soon after.
      await onChange();
    } catch {
      setProblems([]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs">
          <span className="text-muted-foreground">Gallery: </span>
          <span data-testid="gallery-state">{label}</span>
        </span>
        {removable && !confirming && (
          <Button
            ref={ask}
            size="sm"
            variant="outline"
            aria-label={`Remove from gallery… ${name}`}
            onClick={() => setConfirming(true)}
          >
            Remove from gallery…
          </Button>
        )}
      </div>
      {detail && (
        <p className={cn("text-xs", entry.error ? "text-destructive" : "text-muted-foreground")}>{detail}</p>
      )}
      {confirming && (
        <fieldset
          ref={confirmation}
          tabIndex={-1}
          className="m-0 flex min-w-0 flex-col gap-2 rounded-sm border-0 p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <legend className="sr-only">Remove the {name} from the gallery</legend>
          <p className="text-xs text-muted-foreground">
            Deletes its images and its entry in posts.json from the bucket. It stays on Instagram, and the
            select stays posted.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" onClick={() => void remove()} disabled={busy}>
              Remove from gallery
            </Button>
            <Button size="sm" variant="ghost" onClick={keep} disabled={busy}>
              Keep
            </Button>
          </div>
        </fieldset>
      )}
      {problems !== undefined && (
        <p className="text-xs text-destructive">
          {problems.length > 0 ? problems.join(" ") : "Couldn't remove it. Try again."}
        </p>
      )}
    </div>
  );
}

/** The owner's answer for a post Instagram has not confirmed: posted, or not. */
function Resolve({ post, onResolved }: { post: Post; onResolved: () => Promise<void> }) {
  const [step, setStep] = useState<"choose" | "posted" | "not-posted">("choose");
  const [permalink, setPermalink] = useState("");
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[] | undefined>();
  const linkId = `permalink-${post.id}`;

  const answer = async (posted: boolean) => {
    setBusy(true);
    setProblems(undefined);
    try {
      const link = permalink.trim();
      const { error } = await api
        .posts({ id: post.id })
        .resolve.post(posted ? { posted, permalink: link === "" ? null : link } : { posted });
      if (error) {
        setProblems(problemsIn(error.value));
        return;
      }
      await onResolved();
    } catch {
      setProblems([]);
    } finally {
      setBusy(false);
    }
  };

  const submitPosted = (event: FormEvent) => {
    event.preventDefault();
    void answer(true);
  };

  return (
    <div className="mt-1 flex flex-col gap-2">
      {step === "choose" && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setStep("posted")}>
            It was posted…
          </Button>
          <Button size="sm" variant="outline" onClick={() => setStep("not-posted")}>
            It was not posted…
          </Button>
        </div>
      )}
      {step === "posted" && (
        <form onSubmit={submitPosted} className="flex flex-col gap-2">
          <label htmlFor={linkId} className="text-xs font-medium">
            Link to the post on Instagram (optional)
          </label>
          <input
            id={linkId}
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder="https://www.instagram.com/p/…"
            value={permalink}
            onChange={(event) => setPermalink(event.currentTarget.value)}
            className="h-10 rounded-md border bg-background px-3 text-base md:text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="submit" disabled={busy}>
              Mark as posted
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setStep("choose")} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {step === "not-posted" && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            The select goes back to the pool and can be posted again. Check Instagram first: if it is there,
            it would be posted twice.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" onClick={() => void answer(false)} disabled={busy}>
              Mark as not posted
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setStep("choose")} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {problems !== undefined && (
        <p className="text-xs text-destructive">
          {problems.length > 0 ? problems.join(" ") : "Couldn't save. Try again."}
        </p>
      )}
    </div>
  );
}

function DryRunRow({ post, dates }: { post: Post; dates: Intl.DateTimeFormat }) {
  const report = post.report;
  return (
    <li className="flex flex-col gap-6 py-5 sm:flex-row sm:items-start">
      <img
        src={`/api/posts/${encodeURIComponent(post.id)}/frame`}
        alt="The frame this dry run rendered"
        loading="lazy"
        className="aspect-[4/5] w-full max-w-40 shrink-0 rounded-sm border bg-muted object-contain"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
        <span className="text-xs text-muted-foreground">{dates.format(post.createdAt)}</span>
        <p className="whitespace-pre-wrap break-words">{post.caption}</p>
        <p className="text-xs text-muted-foreground">Alt text: {post.altText}</p>
        {report !== null && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Frame</dt>
            <dd>
              {report.frame.width} × {report.frame.height} JPEG, {Math.round(report.frame.bytes / 1024)} KB
            </dd>
            <dt className="text-muted-foreground">Caption</dt>
            <dd className="tabular-nums">
              {report.check.captionCharacters.toLocaleString()} characters, {report.check.hashtags} hashtags
              {post.hashtagSet !== null && ` (set ${post.hashtagSet})`}
            </dd>
            <dt className="text-muted-foreground">Upload</dt>
            <dd className="break-all">{report.upload === null ? "No bucket" : report.upload.key}</dd>
            <dt className="text-muted-foreground">Link</dt>
            <dd className="break-all">
              {report.upload === null
                ? "None"
                : report.upload.url === "public"
                  ? (report.upload.publicUrl ?? "Public URL")
                  : "A one-hour presigned link"}
            </dd>
            <dt className="text-muted-foreground">Account</dt>
            <dd>{report.account === null ? "None connected" : `@${report.account}`}</dd>
          </dl>
        )}
        {report !== null && report.problems.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs">
            <li className="font-medium">A real post would stop:</li>
            {report.problems.map((problem) => (
              <li key={problem} className="text-destructive">
                {problem}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function Thumbnail({ selectId, alt }: { selectId: string | undefined; alt: string }) {
  if (selectId === undefined) {
    return <div aria-hidden className="aspect-[4/5] w-full bg-muted" />;
  }
  return (
    <img
      src={`/api/selects/${encodeURIComponent(selectId)}/thumbnail`}
      alt={alt}
      loading="lazy"
      className="aspect-[4/5] w-full bg-muted object-cover"
    />
  );
}
