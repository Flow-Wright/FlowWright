/** Brand logos (official marks, inline SVG — not lucide UI glyphs). */

/** GitHub octocat mark. Monochrome by design; colored via currentColor. */
export function GithubMark({ className }: { className?: string }): JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.51 11.51 0 0 1 12 5.803c1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.91 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222 0 1.606-.014 2.898-.014 3.293 0 .322.216.694.825.576C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12z" />
    </svg>
  );
}

/** GitLab tanuki mark, full-color (fixed brand fills — brand colors don't theme). */
export function GitlabMark({ className }: { className?: string }): JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path fill="#e24329" d="m12 21.42 3.684-11.333H8.316L12 21.42z" />
      <path fill="#fc6d26" d="M12 21.42 8.316 10.087H3.16L12 21.42z" />
      <path fill="#fca326" d="m3.16 10.087-1.119 3.445a.762.762 0 0 0 .277.852L12 21.42 3.16 10.087z" />
      <path fill="#e24329" d="M3.16 10.087h5.156L6.1 3.27a.381.381 0 0 0-.725 0l-2.215 6.817z" />
      <path fill="#fc6d26" d="m12 21.42 3.684-11.333h5.157L12 21.42z" />
      <path fill="#fca326" d="m20.84 10.087 1.119 3.445a.762.762 0 0 1-.277.852L12 21.42l8.84-11.333z" />
      <path fill="#e24329" d="M20.84 10.087h-5.156L17.9 3.27a.381.381 0 0 1 .725 0l2.215 6.817z" />
    </svg>
  );
}
