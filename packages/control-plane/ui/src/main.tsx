import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles/tokens.css";
import "./styles/parts.css";

createRoot(document.getElementById("root")!).render(<App />);
