import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

const CANONICAL_ORIGIN = "https://scrylens.agras.si";

function redirectLegacyGithubPages(): boolean {
  try {
    const { hostname, pathname, search, hash } = window.location;
    if (hostname !== "ale-grassi.github.io") return false;
    if (pathname !== "/scrylens" && !pathname.startsWith("/scrylens/")) return false;
    if (new URLSearchParams(search).get("noredirect") === "1") return false;

    const stripped = pathname.replace(/^\/scrylens(?=\/|$)/, "") || "/";
    const targetPath = stripped === "/index.html" ? "/" : stripped;
    window.location.replace(`${CANONICAL_ORIGIN}${targetPath}${search}${hash}`);
    return true;
  } catch {
    return false;
  }
}

if (!redirectLegacyGithubPages()) {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );

  // Register lightweight offline app-shell Service Worker in production
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Non-fatal in private/sandboxed browsing contexts
      });
    });
  }
}
