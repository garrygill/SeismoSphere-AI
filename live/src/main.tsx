import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Link } from "react-router-dom";
import "./styles.css";
import { LiveProvider, BASE } from "./lib/store";
import { AuthProvider, RequireAuth } from "./lib/auth";
import { SignInPage, SignUpPage, ForgotPage, ResetPage, WelcomePage } from "./pages/AuthPages";
import { Shell } from "./components/Shell";
import LivePage from "./pages/LivePage";

const EventPage = lazy(() => import("./pages/EventPage"));
const FollowingPage = lazy(() => import("./pages/FollowingPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));
const AccountPage = lazy(() => import("./pages/AccountPage"));
const WorkspacePage = lazy(() => import("./pages/WorkspacePage"));

// GitHub Pages has no server-side routing: 404.html sends deep links here as ?r=/earthquake/abc.
const r = new URLSearchParams(location.search).get("r");
if (r) history.replaceState(null, "", BASE + r.replace(/^\//, "") + location.hash);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter basename={BASE.replace(/\/$/, "")}>
      <AuthProvider>
      <LiveProvider>
        <Shell>
          <Suspense fallback={<div className="panel"><div className="skeleton" /><div className="skeleton" /></div>}>
            <Routes>
              <Route path="/" element={<LivePage />} />
              <Route path="/region/:regionId" element={<LivePage />} />
              <Route path="/earthquake/:eventId" element={<EventPage />} />
              <Route path="/following" element={<FollowingPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="/sign-in" element={<SignInPage />} />
              <Route path="/sign-up" element={<SignUpPage />} />
              <Route path="/forgot-password" element={<ForgotPage />} />
              <Route path="/reset-password" element={<ResetPage />} />
              <Route path="/welcome" element={<RequireAuth><WelcomePage /></RequireAuth>} />
              <Route path="/account" element={<RequireAuth><AccountPage /></RequireAuth>} />
              <Route path="/workspace" element={<RequireAuth><WorkspacePage /></RequireAuth>} />
              <Route path="*" element={<p className="notice">That page does not exist. <Link to="/">Go to the live monitor</Link>.</p>} />
            </Routes>
          </Suspense>
        </Shell>
      </LiveProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
