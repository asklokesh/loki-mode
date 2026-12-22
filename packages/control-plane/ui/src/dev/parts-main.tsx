// Entry of the parts page, served by the dev server at /parts.html and never built into the Hub. ?theme=dark|light, ?density=compact, ?view=frame|parts, ?open=1 for the panel, ?show=menu|dialog|toast.
import { createRoot } from "react-dom/client";
import "../styles/tokens.css";
import "../styles/parts.css";
import "./parts-page.css";
import { Parts } from "./Parts";

const q = new URLSearchParams(location.search);
if (q.get("theme")) document.documentElement.dataset["theme"] = q.get("theme")!;
if (q.get("density")) document.documentElement.dataset["density"] = q.get("density")!;
createRoot(document.getElementById("root")!).render(<Parts />);
