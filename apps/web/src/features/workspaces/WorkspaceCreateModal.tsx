/**
 * Focused "create workspace" form modal.
 * Mounted by WorkspacesPage inside the shared <Modal>; replaces the old jammed-in
 * inline form. The slug auto-derives from the display name until edited by hand.
 */
import { useState } from "react";
import { Building2, ShieldCheck, X } from "lucide-react";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";

/** Lowercase, dash-separated slug from a display name. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function WorkspaceCreateModal({
  pending,
  onSubmit,
  onCancel,
}: {
  pending: boolean;
  onSubmit: (body: { slug: string; name: string }) => void;
  onCancel: () => void;
}): JSX.Element {
  const { t } = useTranslation(["workspaces", "common"]);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const effectiveSlug = slugTouched ? slug : slugify(name);
  const valid = name.trim() !== "" && effectiveSlug !== "";

  const submit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!valid) return;
    onSubmit({ slug: effectiveSlug, name: name.trim() });
  };

  return (
    <form className="fmodal ws-create" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true"><Building2 className="icon" /></span>
        <h3 className="fmodal-title" id="ws-create-title">{t("create.title")}</h3>
        <button type="button" className="fmodal-x" onClick={onCancel} aria-label={t("actions.close", { ns: "common" })}><X className="icon" aria-hidden="true" /></button>
      </div>

      <div className="fmodal-body">
        <label className="field">
          <span>{t("create.displayName")}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("create.namePlaceholder")} aria-label={t("create.name")} />
          <span className="field-hint">{t("create.nameHint")}</span>
        </label>

        <label className="field">
          <span>{t("create.slug")}{!slugTouched && <span className="field-opt">{t("create.slugAuto")}</span>}</span>
          <div className="ws-slug">
            <span className="ws-slug-prefix">/w/</span>
            <input
              value={effectiveSlug}
              onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }}
              placeholder={t("create.slugPlaceholder")}
              aria-label={t("create.slug")}
            />
          </div>
          <span className="field-hint">{t("create.slugHint")}</span>
        </label>
      </div>

      <div className="fmodal-foot">
        <span className="fmodal-note"><ShieldCheck className="icon" aria-hidden="true" /> {t("create.firstAdmin")}</span>
        <Button variant="secondary" onClick={onCancel}>{t("actions.cancel", { ns: "common" })}</Button>
        <Button type="submit" variant="primary" disabled={!valid || pending}>{pending ? t("create.creating") : t("create.submit")}</Button>
      </div>
    </form>
  );
}
