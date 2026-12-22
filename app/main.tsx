import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./globals.css";
import { GenieApp } from "./genie";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GenieApp />
  </StrictMode>,
);
