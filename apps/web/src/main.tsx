import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ActionNoticeHost } from "./AdminActionNotice";
import "./styles.css";
import "./launch-hotfix.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <ActionNoticeHost />
  </StrictMode>,
);
