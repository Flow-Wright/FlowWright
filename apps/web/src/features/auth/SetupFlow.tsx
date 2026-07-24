import { useEffect, useState } from "react";
import { SetupPage } from "./SetupPage";
import { WelcomeAnimation } from "./WelcomeAnimation";
import "../../styles/auth.css";

// Remember, for this browser session, that the welcome has been played — a reload
// mid-setup then goes straight to the wizard instead of replaying the intro.
const SEEN_KEY = "fw.setup.welcomeSeen";
function welcomeSeen(): boolean {
  try { return sessionStorage.getItem(SEEN_KEY) === "1"; } catch { return false; }
}

// How long the welcome→wizard crossfade runs (must match the CSS `w-leave` / stage
// fade-in durations below in styles.css).
const TRANSITION_MS = 600;

/**
 * The `/setup` first-run experience: the welcome animation, then a transition into
 * the two-step setup wizard. `welcome` → (CTA) `leaving` (both mounted, crossfading)
 * → `setup`. Skips straight to the wizard if the welcome was already seen this session.
 */
export function SetupFlow(): JSX.Element {
  const [phase, setPhase] = useState<"welcome" | "leaving" | "setup">(() => (welcomeSeen() ? "setup" : "welcome"));

  useEffect(() => {
    if (phase !== "leaving") return;
    const t = window.setTimeout(() => setPhase("setup"), TRANSITION_MS);
    return () => window.clearTimeout(t);
  }, [phase]);

  const start = (): void => {
    try { sessionStorage.setItem(SEEN_KEY, "1"); } catch { /* private mode — just don't persist */ }
    setPhase("leaving");
  };

  return (
    <div className="fw-setup-flow">
      {phase !== "welcome" && <SetupPage />}
      {phase !== "setup" && <WelcomeAnimation leaving={phase === "leaving"} onGetStarted={start} />}
    </div>
  );
}
