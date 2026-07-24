// React 19's @types/react no longer declares a global `JSX` namespace (it lives
// at `React.JSX`). Re-expose the one member this codebase annotates with.
import type { JSX as ReactJSX } from "react";

declare global {
  namespace JSX {
    type Element = ReactJSX.Element;
  }
}
