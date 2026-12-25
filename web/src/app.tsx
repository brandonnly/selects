import { Ellipsis, GalleryHorizontalEnd, Images, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useLocation } from "react-router";
import { FakeModeBanner } from "@/components/fake-mode-banner";
import { lazyCode, PromptSuspense } from "@/components/prompt-suspense";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { CaptionsScreen } from "./screens/captions";
import { FrameScreen } from "./screens/frame";
import { PostedScreen } from "./screens/posted";
import { QueueScreen } from "./screens/queue";

const LibraryScreen = lazyCode(() =>
  import("./screens/library").then((module) => ({ default: module.LibraryScreen })),
);
const SettingsScreen = lazyCode(() =>
  import("./screens/settings").then((module) => ({ default: module.SettingsScreen })),
);
const daily = [
  { path: "/queue", label: "Queue", icon: GalleryHorizontalEnd, element: <QueueScreen /> },
  { path: "/library", label: "Library", icon: Images, element: <LibraryScreen /> },
  { path: "/posted", label: "Posted", icon: Send, element: <PostedScreen /> },
];
const tools = [
  { path: "/frame", label: "Frame", element: <FrameScreen /> },
  { path: "/captions", label: "Captions", element: <CaptionsScreen /> },
  { path: "/settings", label: "Settings", element: <SettingsScreen /> },
];
const screens = [...daily, ...tools];

export function App() {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const here = pathname.replace(/\/+$/, "");
  useEffect(() => {
    if (pathname) window.scrollTo(0, 0);
    setOpen(false);
  }, [pathname]);
  return (
    <>
      <header className="masthead">
        <div className="page flex min-h-14 items-center justify-between gap-3 md:min-h-20">
          <NavLink
            to="/queue"
            className="flex min-h-11 items-center gap-2 font-serif text-3xl tracking-tight"
          >
            <img src="/favicon.svg" alt="" className="size-8" />
            <span className="md:max-lg:sr-only">Selects</span>
          </NavLink>
          <nav aria-label="Screens" className="desktop-nav hidden md:flex">
            {screens.map(({ path, label }) => (
              <NavLink key={path} to={path}>
                {label}
              </NavLink>
            ))}
          </nav>
          <FakeModeBanner />
        </div>
      </header>
      <main className="page">
        <PromptSuspense
          fallback={
            <p role="status" className="text-sm text-muted-foreground">
              Loading…
            </p>
          }
        >
          <Routes>
            {screens.map(({ path, element }) => (
              <Route key={path} path={path} element={element} />
            ))}
            <Route path="*" element={<Navigate to="/queue" replace />} />
          </Routes>
        </PromptSuspense>
      </main>
      <nav aria-label="Screens" className="dock md:hidden">
        {daily.map(({ path, label, icon: Icon }) => (
          <NavLink key={path} to={path}>
            <Icon aria-hidden />
            {label}
          </NavLink>
        ))}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger data-active={tools.some(({ path }) => here === path)}>
            <Ellipsis aria-hidden />
            More
          </SheetTrigger>
          <SheetContent side="bottom" aria-describedby={undefined} className="tray">
            <SheetTitle className="eyebrow">More</SheetTitle>
            <nav aria-label="More screens" className="flex flex-col divide-y">
              {tools.map(({ path, label }) => (
                <NavLink
                  className="flex min-h-16 items-center justify-between font-serif text-3xl aria-[current=page]:before:mr-3 aria-[current=page]:before:h-2 aria-[current=page]:before:w-3 aria-[current=page]:before:bg-brand"
                  key={path}
                  to={path}
                  onClick={() => setOpen(false)}
                >
                  {label}
                  <span className="ml-auto" aria-hidden>
                    ›
                  </span>
                </NavLink>
              ))}
            </nav>
          </SheetContent>
        </Sheet>
      </nav>
    </>
  );
}
