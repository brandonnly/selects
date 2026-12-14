import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

const variants = {
  /** The main action on a screen: ink in light, paper in dark. */
  default: "bg-primary text-primary-foreground hover:bg-primary/90",
  outline: "bg-secondary text-secondary-foreground hover:bg-foreground/10",
  ghost: "text-muted-foreground hover:bg-foreground/10",
  /** Text and outline only, always with a word: see brand/tokens/README.md. */
  destructive: "text-destructive hover:bg-destructive/10",
} as const;

const sizes = {
  default: "min-h-11 px-5 py-2",
  sm: "min-h-11 px-3 py-2",
} as const;

export function Button({
  variant = "default",
  size = "default",
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: keyof typeof variants; size?: keyof typeof sizes }) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-full text-sm font-medium transition active:scale-[.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    />
  );
}
