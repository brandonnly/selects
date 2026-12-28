const WIDTH_ON_3X_SCREEN = 480;

export function DryRunPicture({ postId }: { postId: string }) {
  return (
    <img
      src={`/api/posts/${encodeURIComponent(postId)}/frame?width=${WIDTH_ON_3X_SCREEN}`}
      alt="The frame this dry run rendered"
      loading="lazy"
      className="aspect-[4/5] w-full max-w-40 shrink-0 rounded-sm border bg-muted object-contain"
    />
  );
}
