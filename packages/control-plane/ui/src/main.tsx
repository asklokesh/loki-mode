import { createRoot } from "react-dom/client";
import { App } from "./App";
import { toast } from "./components/Controls";
import { ErrorBoundary } from "./components/Status";
import "./styles/tokens.css";
import "./styles/parts.css";

// An error outside drawing (a click, a timer, a promise nobody waited for) leaves the page as it is and says so once; the console keeps the details.
let told = 0;
const tell = (): void => {
  if (Date.now() - told < 30_000) return;
  told = Date.now();
  toast({ text: "Something on this page did not work. If it looks wrong, reload it.", error: true });
};
window.addEventListener("error", tell);
window.addEventListener("unhandledrejection", tell);

// The outer boundary: the side bar, the dialogs and the pages before sign-in are outside the one around a page (Shell.tsx). Drawing replaces the plain frame index.html holds for the first paint.
createRoot(document.getElementById("root")!).render(<ErrorBoundary whole><App /></ErrorBoundary>);
