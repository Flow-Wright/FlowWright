/**
 * Scroll-to-top affordance for long pages (runs history, audit log, workers, …).
 *
 * The app shell scrolls the `.detail` main area, not the window (see `#app` grid
 * in styles.css), so this binds to whichever `.detail` is mounted for the current
 * route rather than `window`. It appears once the active pane is scrolled past a
 * threshold and smooth-scrolls it back to the top. A single instance at the shell
 * level covers every page — global, workspace, and admin — because only one
 * `.detail` is rendered at a time.
 */
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ArrowUp } from "lucide-react";
import { useTranslation } from "react-i18next";

/** Show the button once the pane is scrolled past this many pixels. */
const THRESHOLD = 480;

function activePane(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".detail");
}

export function ScrollToTopButton(): JSX.Element | null {
  const { t } = useTranslation("shell");
  const { pathname } = useLocation();
  const [visible, setVisible] = useState(false);

  // Re-bind on navigation: the workspace/admin shells keep one `.detail` across
  // sub-routes, but global pages mount a fresh one — so the element (and its
  // scroll position) can change with the path.
  useEffect(() => {
    const pane = activePane();
    if (!pane) {
      setVisible(false);
      return;
    }
    const onScroll = (): void => setVisible(pane.scrollTop > THRESHOLD);
    onScroll(); // sync immediately for the newly-active pane
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => pane.removeEventListener("scroll", onScroll);
  }, [pathname]);

  const toTop = (): void => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    activePane()?.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
  };

  if (!visible) return null;
  return (
    <button type="button" className="scrolltop" aria-label={t("scrollToTop")} title={t("scrollToTop")} onClick={toTop}>
      <ArrowUp className="icon" aria-hidden="true" />
    </button>
  );
}
