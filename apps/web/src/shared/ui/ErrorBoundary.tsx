import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, Copy, RotateCw } from "lucide-react";
import { MascotImage } from "./MascotImage";
import { i18n } from "../../i18n";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

/**
 * Error boundary with a centred hero, a warning-badged mascot, recovery
 * copy, a copyable error-detail panel (real message + stack), and reload / back
 * actions. Themed light/dark via the --eb-* tokens in styles.css.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, copied: false };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // i18n-ignore -- developer console diagnostic, not product UI
    console.error("Unhandled UI error", error, info.componentStack);
  }

  private copyDetail = (): void => {
    const { error } = this.state;
    if (!error) return;
    const text = error.stack ?? `${error.name}: ${error.message}`;
    void navigator.clipboard?.writeText(text).then(() => {
      this.setState({ copied: true });
      window.setTimeout(() => this.setState({ copied: false }), 1600);
    });
  };

  render(): ReactNode {
    const { error, copied } = this.state;
    if (error !== null) {
      const heading = `${error.name}: ${error.message}`;
      const frames = (error.stack ?? "")
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .filter(Boolean);

      return (
        <div className="eb">
          <div className="eb__glow" aria-hidden="true" />

          <div className="eb__mascot-wrap">
            <MascotImage className="eb__mascot" sizes="104px" />
            <span className="eb__badge" aria-hidden="true">
              <AlertTriangle className="icon" />
            </span>
          </div>

          <h1 className="eb__title">{i18n.t("crash.title")}</h1>
          <p className="eb__sub">{i18n.t("crash.description")}</p>

          <div className="eb__panel">
            <div className="eb__panel-head">
              <span className="eb__dot" aria-hidden="true" />
              <span className="eb__panel-title">{i18n.t("crash.detail")}</span>
              <button type="button" className="eb__copy" onClick={this.copyDetail}>
                <Copy className="icon" aria-hidden="true" />
                {copied ? i18n.t("actions.copied") : i18n.t("actions.copy")}
              </button>
            </div>
            <pre className="eb__code">
              <span className="eb__err-msg">{heading}</span>
              {frames.map((line, i) => (
                <span className="eb__err-frame" key={i}>
                  {"  "}
                  {line}
                </span>
              ))}
            </pre>
          </div>

          <div className="eb__actions">
            <button type="button" className="eb__btn eb__btn--primary" onClick={() => window.location.reload()}>
              <RotateCw className="icon" aria-hidden="true" />
              {i18n.t("actions.reloadView")}
            </button>
            <button
              type="button"
              className="eb__btn eb__btn--ghost"
              onClick={() => {
                this.setState({ error: null, copied: false });
                window.location.assign("/");
              }}
            >
              <ArrowLeft className="icon" aria-hidden="true" />
              {i18n.t("actions.backToDashboard")}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
