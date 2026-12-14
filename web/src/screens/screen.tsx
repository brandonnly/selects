import type { ReactNode } from "react";

export function Screen({
  title,
  children,
  actions,
  hideTitle,
}: {
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  hideTitle?: boolean;
}) {
  return (
    <section className="screen">
      <title>{`${title} · Selects`}</title>
      <div className={hideTitle ? "sr-only" : "flex flex-wrap items-center justify-between gap-3"}>
        <h1 className="display">{title}</h1>
        {actions}
      </div>
      {children}
    </section>
  );
}
