import { lazy, Suspense } from "react";
import { Link, Route, Routes, useLocation } from "react-router-dom";

import { Icon } from "./components/Icon";
import { Studio } from "./studio/Studio";

const Home = lazy(() =>
  import("./Home").then((m) => ({ default: m.Home })),
);
const V2 = lazy(() =>
  import("./v2/V2").then((m) => ({ default: m.V2 })),
);
const V3Classic = lazy(() =>
  import("@classic-v3").then((m) => ({ default: m.V3 })),
);

export const App = () => {
  const { pathname } = useLocation();
  const isStudioRoute = pathname === "/" || pathname === "/v3";

  return (
    <>
      {!isStudioRoute && (
        <nav>
          <Link to="/" className="link-button">
            <Icon name="movie" /> <span className="no-mobile">Studio</span>
          </Link>
          <Link to="/about" className="link-button">
            <Icon name="home" /> <span className="no-mobile">About</span>
          </Link>
          <Link to="/v3-classic" className="link-button">
            <Icon name="movie" /> <span className="no-mobile">Classic V3</span>
          </Link>
          <Link to="/v2" className="link-button">
            <Icon name="history" /> <span className="no-mobile">Legacy V2</span>
          </Link>
          <a
            href="https://github.com/supermosh/supermosh.github.io"
            className="link-button"
          >
            <Icon name="data_object" /> <span className="no-mobile">GitHub</span>
          </a>
        </nav>
      )}
      <Suspense fallback={<div style={{ padding: 24 }}>Loading...</div>}>
        <Routes>
          <Route path="/" element={<Studio />} />
          <Route path="/v3" element={<Studio />} />
          <Route path="/v3-classic" element={<V3Classic />} />
          <Route path="/about" element={<Home />} />
          <Route path="/v2" element={<V2 />} />
        </Routes>
      </Suspense>
    </>
  );
};
