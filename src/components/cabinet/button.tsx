import type { ButtonHTMLAttributes } from "react";

const tones = {
  primary:
    "bg-brass text-on-accent hover:opacity-90",
  quiet:
    "border border-line bg-surface text-fg hover:border-brass",
  danger:
    "border border-danger text-danger hover:bg-danger hover:text-on-accent",
} as const;

export function Button({
  tone = "primary",
  className = "",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: keyof typeof tones }) {
  return (
    <button
      type={type}
      className={`inline-flex h-11 items-center justify-center gap-2 rounded-md px-4 text-sm font-medium transition-opacity duration-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brass disabled:opacity-40 ${tones[tone]} ${className}`}
      {...props}
    />
  );
}
