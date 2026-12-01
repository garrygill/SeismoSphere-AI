import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Link } from "react-router-dom";
import "./styles.css";
import { LiveProvider, BASE } from "./lib/store";
import { Shell } from "./components/Shell";
import LivePage from "./pages/LivePage";

const EventPage = lazy(() => import("./pages/EventPage"));
const FollowingPage = lazy(() => import("./pages/FollowingPage"));
const AdminPage = lazy(() => import("./pages/AdminPage"));

// GitHub Pages has no server-side routing: 404.html sends deep links here as ?r=/earthquake/abc.
const r = new URLSearchParams(location.search).get("r");
if (r) history.replaceState(null, "", BASE + r.replace(/^\//, "") + location.hash);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter basename={BASE.replace(/\/$/, "")}>
      <LiveProvider>
        <Shell>
          <Suspense fallback={<div className="panel"><div className="skeleton" /><div className="skeleton" /></div>}>
            <Routes>
              <Route path="/" element={<LivePage />} />
              <Route path="/region/:regionId" element={<LivePage />} />
              <Route path="/earthquake/:eventId" element={<EventPage />} />
              <Route path="/following" element={<FollowingPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="*" element={<p className="notice">That page does not exist. <Link to="/">Go to the live monitor</Link>.</p>} />
            </Routes>
          </Suspense>
        </Shell>
      </LiveProvider>
    </BrowserRouter>
  </StrictMode>,
);
