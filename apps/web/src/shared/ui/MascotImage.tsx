import badge from "../../assets/brand/mascot-beaver-badge.svg";
import type { CSSProperties } from "react";

// `sizes` is accepted for backwards compatibility with callers but no longer used:
// the mascot is a single vector source that stays crisp at every render size.
export function MascotImage({ alt = "", className, style }: { alt?: string; className?: string; sizes?: string; style?: CSSProperties }): JSX.Element {
  return <img src={badge} alt={alt} className={className} style={style} />;
}
