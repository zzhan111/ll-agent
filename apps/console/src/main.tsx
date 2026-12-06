import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { AuthGate } from "./components/AuthGate";
import { ToastProvider } from "./hooks/toast";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <AuthGate>{(operator, signOut) => <App operator={operator} onSignOut={signOut} />}</AuthGate>
    </ToastProvider>
  </StrictMode>,
);
