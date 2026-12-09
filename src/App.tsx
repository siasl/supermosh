import { Navigate, Route, Routes } from "react-router-dom";

import { AboutPage } from "./studio/AboutModal";
import { Studio } from "./studio/Studio";

export const App = () => (
  <Routes>
    <Route path="/" element={<Studio />} />
    <Route path="/v3" element={<Studio />} />
    <Route path="/about" element={<AboutPage />} />
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>
);
