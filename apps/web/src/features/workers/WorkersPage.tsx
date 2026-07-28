import { PageHeader } from "../../shared/ui/PageHeader";
import { Workers } from "./Workers";
import "../../styles/admin.css";
import { useTranslation } from "react-i18next";

export function WorkersPage(): JSX.Element {
  const { t } = useTranslation("workers");
  return (
    <div className="workers-index">
      <PageHeader
        breadcrumbs={[{ label: t("breadcrumbRoot"), to: "/admin" }, { label: t("title") }]}
        title={t("title")}
        subtitle={t("subtitle")}
      />
      <Workers variant="page" />
    </div>
  );
}
