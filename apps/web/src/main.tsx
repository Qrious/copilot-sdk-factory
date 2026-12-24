import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
// The fonts ship with the app: the board loads nothing from another host.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";
import { applyTheme, savedTheme } from "./theme.ts";

// Before the first paint, so a picked appearance does not flash the other one.
applyTheme(savedTheme(), false);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
