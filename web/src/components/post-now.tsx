import type { Post, PostPreview, Select } from "@selects/server";
import { ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api } from "@/api";
import { Button } from "@/components/ui/button";
import { problemsIn } from "@/lib/autosave";
import { checkedFrame, savedFrameUrl } from "@/lib/frame";
import { pollWhileVisible, untilNextPoll } from "@/lib/polling";
import { describePost, nextChangeAt } from "@/lib/posts";

/** How often a post is checked on while it is being published or its retry is due. */
const POLL_MS = 1500;

type Step =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "confirm"; preview: PostPreview }
  | { step: "sending"; preview: PostPreview }
  | { step: "sent"; post: Post }
  | { step: "failed"; problems: string[] };

/**
 * "Post now" for one select. Posting is permanent, so it goes in two steps: the first shows the
 * frame, caption and alt text that will go out, and only the second sends them.
 */
export function PostNow({
  select,
  refresh = 0,
  onPosted,
}: {
  select: Select;
  /** Changes when the select's capture data or caption is saved, so an open confirmation is built again. */
  refresh?: number;
  onPosted: () => void;
}) {
  const [state, setState] = useState<Step>({ step: "idle" });
  const live = useRef(true);
  // The caller's function changes on each of its renders; the latest is called.
  const posted = useRef(onPosted);
  posted.current = onPosted;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // A post under way is checked on until it settles.
  const dueAt = state.step === "sent" ? nextChangeAt([state.post]) : undefined;
  const sentId = state.step === "sent" && dueAt !== undefined ? state.post.id : undefined;
  // Kept across changes of rate, which start the checks again while an answer may be on its way:
  // one that arrives after a newer answer, or once the post has settled, is ignored.
  const reads = useRef(0);
  const shown = useRef(0);
  const settledId = useRef<string>(undefined);
  useEffect(() => {
    if (sentId === undefined) return;
    return pollWhileVisible(
      async () => {
        const read = ++reads.current;
        const { data } = await api.posts({ id: sentId }).get();
        if (settledId.current === sentId || read < shown.current) return;
        if (!live.current || !data || !("state" in data)) return;
        shown.current = read;
        setState({ step: "sent", post: data });
        if (nextChangeAt([data]) !== undefined) return;
        settledId.current = sentId;
        posted.current();
      },
      () => untilNextPoll(dueAt, POLL_MS),
    );
  }, [sentId, dueAt]);

  // Only the newest preview asked for is shown.
  const reviewTurn = useRef(0);
  const review = async () => {
    const turn = ++reviewTurn.current;
    setState({ step: "loading" });
    const { data, error } = await api
      .selects({ id: select.id })
      .publish.get()
      .catch(() => ({ data: null, error: { status: 0, value: null } }));
    if (!live.current || turn !== reviewTurn.current) return;
    if (data && "caption" in data) setState({ step: "confirm", preview: data });
    else setState({ step: "failed", problems: problemsIn(error?.value) });
  };

  // An open confirmation never shows what was true before a save: it is loaded again.
  const confirming = state.step === "confirm" || state.step === "loading";
  const seen = useRef(refresh);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of `refresh` loads again.
  useEffect(() => {
    if (seen.current === refresh) return;
    seen.current = refresh;
    if (confirming) void review();
  }, [refresh]);

  const send = async (preview: PostPreview) => {
    setState({ step: "sending", preview });
    const { data, error } = await api
      .selects({ id: select.id })
      // Everything the owner was shown: the server refuses if any of it no longer holds.
      .publish.post({
        caption: preview.caption,
        altText: preview.altText,
        hashtagSet: preview.hashtagSet ?? undefined,
        dryRun: preview.dryRun,
        instagram: preview.instagram,
        account: preview.account,
        frame: preview.frame,
      })
      .catch(() => ({ data: null, error: { status: 0, value: null } }));
    if (!live.current) return;
    if (data && "post" in data) {
      setState({ step: "sent", post: data.post });
      posted.current();
    } else {
      setState({ step: "failed", problems: problemsIn(error?.value) });
    }
  };

  if (select.alreadyPosted) return null;
  if (state.step !== "sent" && select.post !== null) {
    return (
      <p className="text-sm text-muted-foreground">
        {select.post === "published"
          ? "Posted. "
          : select.post === "unconfirmed"
            ? "Needs checking: Instagram has not said whether it was posted. "
            : "Being posted. "}
        <Link to="/posted" className="underline underline-offset-4">
          See Posted
        </Link>
      </p>
    );
  }

  switch (state.step) {
    case "idle":
      return <Button onClick={review}>Post now…</Button>;
    case "loading":
      return <p className="text-sm text-muted-foreground">Getting the post ready…</p>;
    case "failed":
      return (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-destructive">
            {state.problems.length > 0 ? state.problems.join(" ") : "Couldn't get the post ready. Try again."}
          </p>
          <Button variant="outline" onClick={review} className="self-start">
            Review again
          </Button>
        </div>
      );
    case "confirm":
    case "sending":
      return (
        <Confirm
          selectId={select.id}
          version={refresh}
          preview={state.preview}
          sending={state.step === "sending"}
          onSend={() => send(state.preview)}
          onCancel={() => setState({ step: "idle" })}
        />
      );
    case "sent":
      return <Sent post={state.post} />;
  }
}

function Confirm({
  selectId,
  version,
  preview,
  sending,
  onSend,
  onCancel,
}: {
  selectId: string;
  version: number;
  preview: PostPreview;
  sending: boolean;
  onSend: () => void;
  onCancel: () => void;
}) {
  // Nothing goes out before its frame has been shown.
  const [frame, setFrame] = useState<"loading" | "shown" | "failed">("loading");
  const [frameTry, setFrameTry] = useState(0);
  const shownFor = useRef(preview.frame);
  if (shownFor.current !== preview.frame) {
    shownFor.current = preview.frame;
    if (frame !== "loading") setFrame("loading");
  }
  const blocked = (!preview.dryRun && preview.problems.length > 0) || frame !== "shown";
  const fake = preview.instagram === "fake";
  // Keyboard focus moves from the button that opened the confirmation to the confirmation.
  const heading = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section aria-label="Confirm the post" className="flex flex-col gap-4 border-b pb-4">
      <p ref={heading} tabIndex={-1} className="text-sm font-medium outline-none">
        {preview.dryRun
          ? "Dry run is on: this is rendered and recorded, and nothing is uploaded or posted."
          : fake
            ? `Fake mode: this goes to the fake Instagram inside Selects${preview.account === null ? "" : ` as @${preview.account}`}. Nothing is posted for real.`
            : `This goes out to ${preview.account === null ? "Instagram" : `@${preview.account}`} and can only be removed in the Instagram app.`}
      </p>
      {fake && preview.dryRun && (
        <p className="text-sm text-muted-foreground">
          Fake mode is on too: even a real post would not leave Selects.
        </p>
      )}
      <CheckedFrame
        key={`${preview.frame}-${frameTry}`}
        selectId={selectId}
        version={version}
        onSettled={setFrame}
      />
      <p role="status" className="sr-only">
        {frame === "loading" && "Loading the frame…"}
      </p>
      {frame === "failed" && (
        <p className="text-sm text-destructive">
          <span role="alert">The frame couldn't be shown.</span>{" "}
          <button
            type="button"
            className="min-h-11 underline underline-offset-2"
            onClick={() => {
              setFrame("loading");
              setFrameTry((n) => n + 1);
            }}
          >
            Try again
          </button>
        </p>
      )}
      <dl className="flex flex-col gap-3 text-sm">
        <div className="flex flex-col gap-1">
          <dt className="font-medium text-muted-foreground">
            Caption
            {preview.hashtagSet !== null && (
              <span className="font-normal"> · hashtag set {preview.hashtagSet}</span>
            )}
          </dt>
          <dd className="whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2">
            {preview.caption || <span className="italic text-muted-foreground">Empty</span>}
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="font-medium text-muted-foreground">Alt text</dt>
          <dd className="whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2">
            {preview.altText || <span className="italic text-muted-foreground">Empty</span>}
          </dd>
        </div>
      </dl>
      {preview.problems.length > 0 && (
        <ul className="flex flex-col gap-1 text-sm">
          {preview.problems.map((problem) => (
            <li key={problem} className="text-destructive">
              {problem}
            </li>
          ))}
          {preview.dryRun && <li className="text-muted-foreground">A real post would stop here.</li>}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button onClick={onSend} disabled={blocked || sending}>
          {sending
            ? "Sending…"
            : preview.dryRun
              ? "Dry run"
              : fake
                ? "Post to the fake Instagram"
                : "Post to Instagram"}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={sending}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

function CheckedFrame({
  selectId,
  version,
  onSettled,
}: {
  selectId: string;
  version: number;
  onSettled: (frame: "shown" | "failed") => void;
}) {
  const [url] = useState(() => savedFrameUrl(selectId, version));
  const [picture, setPicture] = useState<string>();
  useEffect(() => {
    const asked = new AbortController();
    let made: string | undefined;
    checkedFrame(url, asked.signal).then(
      (frame) => {
        if (asked.signal.aborted) return;
        made = URL.createObjectURL(frame);
        setPicture(made);
      },
      () => {
        if (!asked.signal.aborted) onSettled("failed");
      },
    );
    return () => {
      asked.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [url, onSettled]);
  const box = "mx-auto aspect-[4/5] w-full max-w-60 rounded-sm border bg-muted object-contain";
  if (picture === undefined) return <div className={box} />;
  return (
    <img
      src={picture}
      alt="The frame that will be posted"
      onLoad={() => onSettled("shown")}
      onError={() => {
        setPicture(undefined);
        onSettled("failed");
      }}
      className={box}
    />
  );
}

function Sent({ post }: { post: Post }) {
  const { label, detail } = describePost(post);
  return (
    <div role="status" className="flex flex-col gap-2 text-sm">
      <p className="font-medium">{label}</p>
      {detail && (
        <p
          className={
            post.state === "failed" || post.state === "unconfirmed"
              ? "text-destructive"
              : "text-muted-foreground"
          }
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
      <Link
        to="/posted"
        className="inline-flex min-h-11 items-center self-start text-muted-foreground underline underline-offset-4"
      >
        {post.state === "dry-run" ? "See the dry run in Posted" : "See Posted"}
      </Link>
    </div>
  );
}
