import type { Select } from "@selects/server";
import { createSaves } from "./saves";

export type QueueView = { queue: Select[]; pool: Select[]; version?: string };
type Saved = { selectIds: string[]; version: string };
type Answer<T> = { data: T | null; error: unknown };

const idsOf = (view: QueueView) => view.queue.map((select) => select.id);

export function createQueueSync({
  read,
  save,
  show,
  showLoadFailed,
  showSaveFailed,
  onAnswer,
}: {
  read: () => Promise<Answer<QueueView>>;
  save: (selectIds: string[]) => Promise<Answer<QueueView | Saved>>;
  show: (view: QueueView) => void;
  showLoadFailed: (failed: boolean) => void;
  showSaveFailed: (failed: boolean) => void;
  onAnswer: () => void;
}) {
  const saves = createSaves();
  let reads = 0;
  let shownRead = 0;
  let version: string | undefined;
  let unsaved: string | undefined;

  const display = (view: QueueView) => {
    version = view.version;
    if (idsOf(view).join() === unsaved) saveFailed(undefined);
    show(view);
  };
  const saveFailed = (ids: string | undefined) => {
    unsaved = ids;
    showSaveFailed(ids !== undefined);
  };

  const load = async () => {
    const began = saves.started();
    const order = ++reads;
    let failed = true;
    try {
      const { data, error } = await read();
      if (data && began === saves.started() && order > shownRead) {
        shownRead = order;
        display(data);
      }
      failed = error !== null;
    } catch {}
    // How a read went says nothing about now once a later one has been shown.
    if (order >= shownRead) showLoadFailed(failed);
  };

  /** The answer to a save can be lost after the server saved it. A queue other than the one sent is not shown. */
  const checkFailedSave = async (sent: string) => {
    const began = saves.started();
    const order = ++reads;
    try {
      const { data } = await read();
      if (!data || began !== saves.started() || order <= shownRead || idsOf(data).join() !== sent) return;
      shownRead = order;
      display(data);
    } catch {}
  };

  return {
    /** Reads the queue, unless a change is on its way: its answer tells whether to read again. */
    load: async () => {
      if (saves.waiting() === 0) await load();
    },
    change(view: QueueView): Promise<void> {
      show(view);
      const selectIds = idsOf(view);
      const sent = selectIds.join();
      const onFailure = () => {
        saveFailed(sent);
        void checkFailedSave(sent);
      };
      return saves.save(
        () => save(selectIds),
        ({ data, error }) => {
          if (error !== null) onFailure();
          else {
            saveFailed(undefined);
            if (data && "queue" in data) display(data);
            else if (data?.selectIds.join() !== sent || data.version !== version) void load();
          }
          onAnswer();
        },
        onFailure,
      );
    },
  };
}
