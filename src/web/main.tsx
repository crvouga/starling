import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/theme.css";
import { App } from "./App.tsx";
import { DesktopDownloadGate } from "./components/DesktopDownload.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <DesktopDownloadGate>
      <App />
    </DesktopDownloadGate>
  </StrictMode>,
);
