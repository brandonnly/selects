import type { Select } from "@selects/server";
import { X } from "lucide-react";
import { useRef, useState } from "react";
import { api } from "@/api";
import { FramePreview } from "@/components/frame-preview";
import { PostNow } from "@/components/post-now";
import { SelectCaption } from "@/components/select-caption";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CaptureEditor } from "./capture-editor";

export function SelectDetails({
  select,
  onClose,
  onDeleted,
  onChanged,
}: {
  select: Select | undefined;
  onClose: () => void;
  onDeleted: () => void;
  /** Called when something about the select was saved. */
  onChanged: () => void;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(false);
  /** Bumped by each save, so the frame preview renders again. */
  const [version, setVersion] = useState(0);
  /** Bumped by each saved caption, so an open Post now is built again. */
  const [captionVersion, setCaptionVersion] = useState(0);

  // The select on show now, so an answer that arrives after the dialog moved on is ignored.
  const shown = useRef(select?.id);
  shown.current = select?.id;

  const remove = async () => {
    if (select === undefined) return;
    const { id } = select;
    setDeleting(true);
    // A request that throws counts as failed, so the dialog never stays on "Deleting".
    const failed = await api
      .selects({ id })
      .delete()
      .then(({ error }) => error)
      .catch(() => ({ status: 0 }))
      .finally(() => setDeleting(false));
    if (shown.current !== id) return;
    // A 404 means it was deleted elsewhere in the meantime, which is the same outcome.
    if (!failed || failed.status === 404) {
      setConfirming(false);
      onDeleted();
    } else setError(true);
  };

  const changed = () => {
    setVersion((n) => n + 1);
    onChanged();
  };

  return (
    <Sheet
      open={select !== undefined}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      {select && (
        <SheetContent
          aria-describedby={undefined}
          showCloseButton={false}
          onOpenAutoFocus={() => {
            if (document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            if (!opener.current?.isConnected) return;
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          }}
          className="w-full gap-0 pt-[env(safe-area-inset-top)] sm:max-w-4xl"
        >
          <div className="flex items-center justify-between gap-3 border-b px-5 py-2">
            <SheetTitle className="min-w-0 truncate font-mono text-sm font-normal">
              {select.fileName}
            </SheetTitle>
            <SheetClose asChild>
              <Button aria-label="Close" variant="ghost" className="-mr-2 size-11 p-0">
                <X aria-hidden className="size-5" />
              </Button>
            </SheetClose>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto pb-[calc(2rem+env(safe-area-inset-bottom))] md:grid md:grid-cols-[.9fr_1fr]">
            <div className="bg-muted p-6 md:sticky md:top-0 md:grid md:h-[calc(100dvh-4rem-env(safe-area-inset-top))] md:place-items-center md:self-start">
              <div className="print mx-auto w-full max-w-[min(36svh,21rem)] md:max-w-[min(64svh,24rem)]">
                <FramePreview
                  key={select.id}
                  selectId={select.id}
                  version={version}
                  alt={`${select.fileName} on its frame`}
                />
              </div>
            </div>
            <div className="flex min-w-0 flex-col gap-5 px-5 pt-5 md:px-7 md:pt-8">
              {select.alreadyPosted ? (
                <p className="text-sm text-muted-foreground">Already posted. Excluded from future picks.</p>
              ) : (
                <PostNow
                  key={select.id}
                  select={select}
                  refresh={version + captionVersion}
                  onPosted={onChanged}
                />
              )}
              <Tabs defaultValue="capture">
                <TabsList className="mb-5 w-full" aria-label="Select details">
                  <TabsTrigger className="px-2" value="capture">
                    Capture data
                  </TabsTrigger>
                  <TabsTrigger className="px-2" value="caption">
                    Caption
                  </TabsTrigger>
                  <TabsTrigger className="px-2" value="file">
                    File
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="capture" forceMount className="data-[state=inactive]:hidden">
                  <CaptureEditor key={select.id} selectId={select.id} onSaved={changed} />
                </TabsContent>
                <TabsContent value="caption" forceMount className="data-[state=inactive]:hidden">
                  <SelectCaption
                    key={select.id}
                    selectId={select.id}
                    refresh={version}
                    onSaved={() => setCaptionVersion((n) => n + 1)}
                  />
                </TabsContent>
                <TabsContent value="file" className="flex flex-col items-start gap-5">
                  <p className="font-mono text-sm">
                    {select.width} × {select.height} · {select.format.toUpperCase()} ·{" "}
                    {formatBytes(select.bytes)}
                  </p>
                  <Dialog
                    open={confirming}
                    onOpenChange={(value) => {
                      setConfirming(value);
                      setError(false);
                    }}
                  >
                    <DialogTrigger asChild>
                      <Button variant="destructive" className="-ml-5">
                        Delete
                      </Button>
                    </DialogTrigger>
                    <DialogContent showCloseButton={false}>
                      <DialogTitle className="section-title">Delete this select?</DialogTitle>
                      <DialogDescription>
                        Deletes the original and its thumbnail. The same file can't be added again.
                      </DialogDescription>
                      {error && (
                        <p role="alert" className="text-sm text-destructive">
                          Couldn't delete it. Try again.
                        </p>
                      )}
                      <DialogFooter>
                        <DialogClose asChild>
                          <Button variant="outline" disabled={deleting}>
                            Keep
                          </Button>
                        </DialogClose>
                        <Button variant="destructive" onClick={remove} disabled={deleting}>
                          {deleting ? "Deleting…" : "Delete for good"}
                        </Button>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                </TabsContent>
              </Tabs>
            </div>
          </div>
        </SheetContent>
      )}
    </Sheet>
  );
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
