/**
 * A small WYSIWYG rich-text editor (Tiptap) for authoring announcement bodies.
 * Emits HTML via `onChange` (rendered elsewhere through {@link RichText}, which
 * sanitizes it). Toolbar: bold / italic / heading / bullet list / link.
 */
import { useEffect } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import { Bold, Italic, Heading2, List, Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";

export function RichTextEditor({ value, onChange }: { value: string; onChange: (html: string) => void }): JSX.Element | null {
  const { t } = useTranslation("settings");
  const editor = useEditor({
    extensions: [StarterKit, Link.configure({ openOnClick: false })],
    content: value,
    // Defer creation until after mount — rendering the editor synchronously during
    // React's render phase (the v3 default) leaves the ProseMirror view unready when
    // the sync effect below calls getHTML(), which throws.
    immediatelyRender: false,
    onUpdate: ({ editor }) => onChange(editor.getHTML()),
  });

  // Keep the editor in sync when the draft is reset/loaded from outside (e.g.
  // switching from create to edit) without clobbering in-progress typing.
  useEffect(() => {
    if (editor && !editor.isDestroyed && value !== editor.getHTML()) editor.commands.setContent(value, { emitUpdate: false });
  }, [value, editor]);

  if (!editor) return null;

  const setLink = (): void => {
    const prev = editor.getAttributes("link").href as string | undefined;
    const url = window.prompt(t("announcements.linkPrompt"), prev ?? "https://");
    if (url === null) return;
    if (url === "") editor.chain().focus().extendMarkRange("link").unsetLink().run();
    else editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
  };

  const btn = (active: boolean, label: string, onClick: () => void, icon: JSX.Element): JSX.Element => (
    <button type="button" className={`rt-btn ${active ? "is-active" : ""}`} aria-label={label} title={label} aria-pressed={active} onClick={onClick}>
      {icon}
    </button>
  );

  return (
    <div className="rt-editor">
      <div className="rt-toolbar" role="toolbar" aria-label={t("announcements.toolbar")}>
        {btn(editor.isActive("bold"), t("announcements.bold"), () => editor.chain().focus().toggleBold().run(), <Bold className="icon" />)}
        {btn(editor.isActive("italic"), t("announcements.italic"), () => editor.chain().focus().toggleItalic().run(), <Italic className="icon" />)}
        {btn(editor.isActive("heading", { level: 2 }), t("announcements.heading"), () => editor.chain().focus().toggleHeading({ level: 2 }).run(), <Heading2 className="icon" />)}
        {btn(editor.isActive("bulletList"), t("announcements.bulletList"), () => editor.chain().focus().toggleBulletList().run(), <List className="icon" />)}
        {btn(editor.isActive("link"), t("announcements.link"), setLink, <Link2 className="icon" />)}
      </div>
      <EditorContent editor={editor} className="rt-content" />
    </div>
  );
}
