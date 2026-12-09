import { useEffect } from "react";
import { Navigate, Route, Routes } from "react-router-dom";

import { Studio } from "./studio/Studio";

const README_URL = "https://github.com/siasl/supermosh#readme";

const AboutRedirect = () => {
  useEffect(() => {
    window.location.replace(README_URL);
  }, []);
  return (
    <div style={{ padding: 24 }}>
      Opening README...{" "}
      <a href={README_URL} rel="noreferrer">
        View on GitHub
      </a>
    </div>
  );
};

export const App = () => (
  <Routes>
    <Route path="/" element={<Studio />} />
    <Route path="/v3" element={<Studio />} />
    <Route path="/about" element={<AboutRedirect />} />
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>
);
