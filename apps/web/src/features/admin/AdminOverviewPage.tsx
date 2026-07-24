/**
 * Instance overview: global health and cross-workspace aggregates for
 * instance administrators. Reuses the instance dashboard (queue depth, run
 * health, recent activity) as the `/admin` landing surface.
 */
import { DashboardPage } from "../dashboard/DashboardPage";
import "../../styles/admin.css";

export function AdminOverviewPage(): JSX.Element {
  return <DashboardPage />;
}
