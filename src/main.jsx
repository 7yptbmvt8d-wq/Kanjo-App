import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import UpdateBanner from "./UpdateBanner.jsx";
import ErrorBoundary from "./ErrorBoundary.jsx";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
      <UpdateBanner />
    </ErrorBoundary>
  </React.StrictMode>
);
