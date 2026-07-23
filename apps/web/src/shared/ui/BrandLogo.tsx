import { useThemeStore } from "../lib/theme";

type BrandTone = "blue" | "black" | "white";

interface BrandAssetProps {
  className?: string;
  label?: string;
  tone?: BrandTone;
}

const wordmarkAssets: Record<BrandTone, string> = {
  blue: "/brand/flowwright-wordmark.svg",
  black: "/brand/flowwright-wordmark-black.svg",
  white: "/brand/flowwright-wordmark-white.svg",
};

const markAssets: Record<BrandTone, string> = {
  blue: "/brand/flowwright-mark.svg",
  black: "/brand/flowwright-mark-black.svg",
  white: "/brand/flowwright-mark-white.svg",
};

function accessibility(label: string | undefined): { alt: string; "aria-hidden"?: true } {
  return label ? { alt: label } : { alt: "", "aria-hidden": true };
}

export function BrandMark({ className, label, tone = "blue" }: BrandAssetProps): JSX.Element {
  return <img className={className} src={markAssets[tone]} {...accessibility(label)} />;
}

export function BrandWordmark({ className, label, tone = "blue" }: BrandAssetProps): JSX.Element {
  return <img className={className} src={wordmarkAssets[tone]} {...accessibility(label)} />;
}

export function BrandLockup({ className, label = "FlowWright", tone }: BrandAssetProps): JSX.Element {
  // The mark tile (blue square) reads on both themes; the wordmark defaults to
  // the dark glyph on the light theme and the white glyph on dark, unless a
  // caller pins a tone explicitly.
  const resolved = useThemeStore((s) => s.resolved);
  const wordmarkTone: BrandTone = tone ?? (resolved === "light" ? "black" : "white");
  return (
    <span className={`brand-lockup${className ? ` ${className}` : ""}`} role="img" aria-label={label}>
      <img className="brand-lockup-mark" src="/brand/flowwright-mark-tile.svg" alt="" aria-hidden="true" />
      <BrandWordmark className="brand-lockup-wordmark" tone={wordmarkTone} />
    </span>
  );
}
