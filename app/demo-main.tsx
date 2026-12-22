import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./globals.css";
import ChatComposerDemo from "../demo";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <div className="grid min-h-screen place-items-center bg-zinc-50 p-6 dark:bg-zinc-950">
      <ChatComposerDemo />
    </div>
  </StrictMode>,
);
