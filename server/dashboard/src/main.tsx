import { IncomingCall } from "./components/IncomingCall";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { ApiError, isRateLimited, isServerAway, setUnauthorizedHandler } from "./api";
import { App } from "./App";
import { Reminders } from "./components/Reminders";
import { Toaster } from "@/components/ui/sonner";
import { LazyMotion, MotionConfig } from "motion/react";

const loadMotionFeatures = () => import("@/lib/motionFeatures").then((r) => r.default);
import { TooltipProvider } from "@/components/ui/tooltip";
// Inter, bundled with the app (no font CDN).
import "@fontsource-variable/inter";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      // Server restarting: keep asking for 40 s before showing an error, and go on every 5 s after that, so nobody is
      // left on an error page that "Try again" would have fixed.
      // Over the request limit: wait as long as the server says, then ask again, instead of showing an error.
      retry: (count, err) => (isServerAway(err) ? count < 20 : isRateLimited(err) ? count < 3 : !(err instanceof ApiError && err.status < 500) && count < 2),
      retryDelay: (count, err) => (isServerAway(err) ? 2000 : isRateLimited(err) ? (err.retryAfter ?? 5) * 1000 + Math.random() * 1000 : Math.min(1000 * 2 ** count, 30_000)),
      refetchInterval: (q) => (q.state.status === "error" && isServerAway(q.state.error) ? 5000 : false),
    },
  },
});

// Any 401 means the 12 h session ended: re-check /api/me, which flips the app to sign-in.
setUnauthorizedHandler(() => {
  queryClient.setQueryData(["me"], null);
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <MotionConfig reducedMotion="user">
        <LazyMotion features={loadMotionFeatures} strict>
        <TooltipProvider delayDuration={300}>
          <App />
          <Reminders />
          <IncomingCall />
          <Toaster />
        </TooltipProvider>
        </LazyMotion>
        </MotionConfig>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
