/**
 * Renders admin-authored rich-text (HTML) safely. The HTML comes from the
 * announcement editor and is shown to every signed-in user, so it MUST be
 * sanitized at render — DOMPurify strips `<script>`, inline `on*` handlers, and
 * `javascript:` URLs. This is the XSS control for the announcements feature.
 * Links open in a new tab with `noopener`.
 */
import DOMPurify from "dompurify";

// Force external-safe link attributes on any anchor DOMPurify keeps.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

export function RichText({ html }: { html: string }): JSX.Element {
  return <div className="richtext" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;
}
