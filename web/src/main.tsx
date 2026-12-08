import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { DialogHost } from "./components/DialogHost";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles/global.css";
import "./styles/ui-polish.css";
import "./styles/redesign.css";
import { applyTheme, readStoredTheme } from "./utils/theme";

applyTheme(readStoredTheme("light"));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary fullPage>
      <App />
    </ErrorBoundary>
    <DialogHost />
  </React.StrictMode>
);
