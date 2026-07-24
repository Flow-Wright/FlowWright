import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { App } from "./app/App";
import { BeaverLoader } from "./shared/ui/BeaverLoader";
import { ConfirmProvider } from "./shared/ui/ConfirmDialog";
import { StepUpProvider } from "./shared/ui/StepUpDialog";
import "./styles.css";
import { initI18n } from "./i18n";
import "./fonts.css";

for (const href of ["/fonts/hanken-grotesk-latin-wght-normal.woff2", "/fonts/space-grotesk-latin-wght-normal.woff2"]) {
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "font";
  link.type = "font/woff2";
  link.crossOrigin = "anonymous";
  link.href = href;
  document.head.append(link);
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

const root = document.getElementById("root");
async function bootstrap(): Promise<void> {
  if (!root) return;
  await initI18n();
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <ConfirmProvider>
            <StepUpProvider>
              <Suspense fallback={<BeaverLoader variant="page" />}>
                <App />
              </Suspense>
            </StepUpProvider>
          </ConfirmProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>
  );
}
void bootstrap();
