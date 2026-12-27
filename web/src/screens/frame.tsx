import type { FontOverride, FrameField, FrameSettings, Select } from "@selects/server";
import { memo, type ReactNode, useEffect, useState } from "react";
import { api } from "@/api";
import {
  Select as ChoiceSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useAutosave, useSettled } from "@/lib/autosave";
import { previewUrl } from "@/lib/frame";
import { cn } from "@/lib/utils";
import { Screen } from "./screen";

/** How long settings must stay still before the preview renders and they are saved. */
const SETTLE_MS = 350;
/** The preview is rendered at half the frame's width: sharp on a phone, quick to make. */
const PREVIEW_WIDTH = 720;

const FIELD_LABELS: Record<FrameField, string> = {
  camera: "Camera",
  lens: "Lens",
  focalLength: "Focal length",
  shutter: "Shutter speed",
  aperture: "Aperture",
  iso: "ISO",
  coordinates: "Coordinates",
  date: "Date",
};

type Options = {
  typefaces: { id: FrameSettings["typeface"]; name: string }[];
  fontOverride: FontOverride | null;
  maxBorder: number;
};

export function FrameScreen() {
  const [settings, setSettings] = useState<FrameSettings | undefined>();
  const [options, setOptions] = useState<Options | undefined>();
  const [selects, setSelects] = useState<Select[] | undefined>();
  const [previewId, setPreviewId] = useState<string | undefined>();
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState<FrameSettings | undefined>();

  useEffect(() => {
    let live = true;
    Promise.all([api.frame.get(), api.selects.get()])
      .then(([frame, library]) => {
        if (!live) return;
        if (frame.data) {
          const { settings: saved, ...rest } = frame.data;
          setLoaded(saved);
          setSettings(saved);
          setOptions(rest);
        }
        if (library.data) {
          setSelects(library.data);
          setPreviewId(library.data[0]?.id);
        }
        setLoadError(frame.error !== null || library.error !== null);
      })
      .catch(() => {
        if (live) setLoadError(true);
      });
    return () => {
      live = false;
    };
  }, []);

  const settled = useSettled(settings, SETTLE_MS);
  const save = useAutosave({
    value: settings,
    loaded,
    save: (next) => api.frame.put(next),
    url: "/api/frame",
    ms: SETTLE_MS,
  }).state;

  const change = (update: Partial<FrameSettings>) =>
    setSettings((current) => (current === undefined ? current : { ...current, ...update }));

  return (
    <Screen title="Frame">
      {loadError && <p className="text-sm text-destructive">Can't reach the server.</p>}
      <div className="workbench">
        <section aria-labelledby="preview" className="flex min-w-0 flex-col gap-6 md:sticky md:top-5">
          <h2 id="preview" className="sr-only">
            Preview
          </h2>
          <Preview
            url={
              previewId !== undefined && settled !== undefined
                ? previewUrl(previewId, settled, PREVIEW_WIDTH)
                : undefined
            }
            pending={settings !== settled}
            empty={selects?.length === 0}
          />
          {selects !== undefined && selects.length > 1 && (
            <PreviewPicker selects={selects} chosen={previewId} onChoose={setPreviewId} />
          )}
        </section>

        {settings !== undefined && options !== undefined && (
          <form
            aria-label="Frame settings"
            className="flex flex-col gap-6"
            onSubmit={(event) => event.preventDefault()}
          >
            <Choice
              legend="Frame color"
              name="color"
              value={settings.color}
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
              onChange={(color) => change({ color })}
            />

            <label className="flex flex-col gap-2 text-sm">
              <span className="flex justify-between font-medium">
                Border
                <span className="tabular-nums text-muted-foreground">{settings.border} px</span>
              </span>
              <input
                type="range"
                min={0}
                max={options.maxBorder}
                step={4}
                value={settings.border}
                onChange={(event) => change({ border: Number(event.currentTarget.value) })}
                className="accent-primary"
              />
            </label>

            <div className="flex flex-col gap-2 text-sm">
              <label htmlFor="typeface" className="font-medium">
                Typeface
              </label>
              <ChoiceSelect
                value={settings.typeface}
                onValueChange={(value) => change({ typeface: value as FrameSettings["typeface"] })}
              >
                <SelectTrigger id="typeface" aria-describedby="typeface-note">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.typefaces.map((typeface) => (
                    <SelectItem key={typeface.id} value={typeface.id}>
                      {typeface.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </ChoiceSelect>
              <span id="typeface-note">
                <FontOverrideNote override={options.fontOverride} />
              </span>
            </div>

            <fieldset className="grid gap-x-6 text-sm sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
              <legend className="section-title mb-2">Capture data</legend>
              {(Object.keys(FIELD_LABELS) as FrameField[]).map((field) => (
                <label
                  htmlFor={`frame-${field}`}
                  key={field}
                  className="flex items-center gap-2 border-b py-1"
                >
                  <Switch
                    id={`frame-${field}`}
                    checked={settings.fields[field]}
                    onCheckedChange={(checked) =>
                      change({ fields: { ...settings.fields, [field]: checked } })
                    }
                  />
                  {FIELD_LABELS[field]}
                </label>
              ))}
              <span className="col-span-full pt-2 text-xs text-muted-foreground">
                A field a photo doesn't have is left off its frame.
              </span>
            </fieldset>

            <Choice
              legend="Coordinates as"
              name="coordinateFormat"
              value={settings.coordinateFormat}
              options={[
                { value: "dms", label: "Degrees, minutes, seconds" },
                { value: "decimal", label: "Decimal degrees" },
              ]}
              onChange={(coordinateFormat) => change({ coordinateFormat })}
            />

            <p role="status" className="min-h-5 text-sm text-muted-foreground">
              {save === "saving" && "Saving…"}
              {save === "saved" && "Saved."}
              {save === "failed" && (
                <span className="text-destructive">Couldn't save. Change a setting to try again.</span>
              )}
            </p>
          </form>
        )}
      </div>
    </Screen>
  );
}

/**
 * The rendered frame. A new render is loaded behind the one on show and swapped in once it
 * arrives, so the preview never blanks while a setting changes.
 */
function Preview({ url, pending, empty }: { url: string | undefined; pending: boolean; empty: boolean }) {
  const [shown, setShown] = useState<string | undefined>();
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    if (url === undefined) return;
    let live = true;
    setState("loading");
    const image = new Image();
    image.onload = () => {
      if (!live) return;
      setShown(url);
      setState("ready");
    };
    image.onerror = () => {
      if (live) setState("failed");
    };
    image.src = url;
    return () => {
      live = false;
      image.onload = null;
      image.onerror = null;
    };
  }, [url]);

  const busy = pending || (url !== undefined && state === "loading");

  return (
    <div className="flex flex-col gap-2">
      <div
        aria-busy={busy}
        className="print mx-auto w-full max-w-[min(39svh,26rem)] overflow-hidden bg-muted md:max-w-[min(46svh,26rem)]"
      >
        {shown !== undefined && (
          <img
            src={shown}
            alt="The frame with these settings"
            className={cn("size-full object-contain transition-opacity", busy && "opacity-70")}
          />
        )}
        {empty && (
          <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted-foreground">
            Add a photo in the Library to preview the frame.
          </p>
        )}
      </div>
      {state === "failed" && (
        <p className="text-center text-sm text-destructive">Couldn't render the preview.</p>
      )}
    </div>
  );
}

/**
 * Draws a button for every photo, so it skips the renders each slider step and keystroke causes. An
 * inline callback or a list filtered while rendering would undo that: pass props that stay the same.
 */
export const PreviewPicker = memo(function PreviewPicker({
  selects,
  chosen,
  onChoose,
}: {
  selects: Select[];
  chosen: string | undefined;
  onChoose: (id: string) => void;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Preview with</legend>
      <div className="-mx-1 flex snap-x gap-1.5 overflow-x-auto p-1.5">
        {selects.map((select) => (
          <label
            key={select.id}
            className="relative h-16 w-14 shrink-0 cursor-pointer snap-start scroll-ml-1.5 overflow-hidden bg-muted has-[:checked]:outline-2 has-[:checked]:outline-offset-2 has-[:checked]:outline-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
          >
            <input
              type="radio"
              name="preview-select"
              className="sr-only"
              checked={select.id === chosen}
              onChange={() => onChoose(select.id)}
            />
            <img
              src={`/api/selects/${select.id}/thumbnail`}
              alt={select.fileName}
              loading="lazy"
              className="size-full object-cover"
            />
          </label>
        ))}
      </div>
    </fieldset>
  );
});

function FontOverrideNote({ override }: { override: FontOverride | null }) {
  if (override === null) {
    return (
      <span className="text-xs text-muted-foreground">
        To use another font, put its file in the <code>fonts</code> folder of the data folder.
      </span>
    );
  }
  if (!override.usable) {
    return (
      <span className="text-xs text-destructive">
        {override.fileName} in the data folder can't be used: the file is unreadable or is missing a character
        the frame prints. The typeface chosen here is used instead.
      </span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground">
      {override.fileName} from the data folder is used in place of this typeface.
    </span>
  );
}

function Choice<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
}: {
  legend: ReactNode;
  name: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2 text-sm">
      <legend className="mb-2 font-medium">{legend}</legend>
      <div className="flex rounded-xl bg-muted p-1">
        {options.map((option) => (
          <label
            key={option.value}
            className="flex flex-1 cursor-pointer items-center justify-center rounded-lg px-2 py-1 text-center text-muted-foreground has-[:checked]:bg-primary has-[:checked]:text-primary-foreground has-[:checked]:shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              className="sr-only"
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
