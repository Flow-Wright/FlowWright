import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

// happy-dom (the test env) lacks the DOM features DOMPurify needs, so we can't
// exercise real stripping here — that's covered by the e2e browser check. What we
// assert at the unit level is the security contract: RichText renders ONLY what
// DOMPurify.sanitize returns, never the raw input. So we spy on sanitize.
vi.mock("dompurify", () => {
  const sanitize = vi.fn((html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, "[stripped]"));
  return { default: { sanitize, addHook: vi.fn() } };
});

import DOMPurify from "dompurify";
import { RichText } from "../src/shared/ui/RichText";

describe("RichText (announcements XSS control)", () => {
  it("passes the raw HTML through DOMPurify.sanitize and renders only its output", () => {
    const raw = "<strong>Hi</strong><script>window.__pwned=1</script>";
    const { container } = render(<RichText html={raw} />);
    // The component delegated sanitization rather than trusting the input.
    expect(DOMPurify.sanitize).toHaveBeenCalledWith(raw);
    const html = container.querySelector(".richtext")!.innerHTML;
    expect(html).toContain("<strong>Hi</strong>");
    expect(html).not.toContain("<script");
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });
});
