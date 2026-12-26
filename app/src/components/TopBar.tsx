import { useEffect, useState } from "react";

export type DashboardTab = "oracle" | "replay" | "shield";

interface TopBarProps {
  mode: "landing" | "dashboard";
  activeTab?: DashboardTab;
  onSelectTab?: (tab: DashboardTab) => void;
  onRefresh?: () => void;
  refreshDisabled?: boolean;
  onStartTour?: () => void;
}

const GITHUB_URL = "https://github.com/sscodings/stellar";

export function TopBar({
  mode,
  activeTab,
  onSelectTab,
  onRefresh,
  refreshDisabled,
  onStartTour,
}: TopBarProps) {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 16);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const scrollToSection = (
    e: React.MouseEvent<HTMLAnchorElement>,
    id: string
  ) => {
    e.preventDefault();
    const reduced =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  };

  return (
    <header className={`site-topbar ${scrolled ? "site-topbar-solid" : ""}`}>
      <div className="site-topbar-inner">
        <a href="#/" className="site-brand">
          <span className="site-logo" aria-hidden="true">
            B
          </span>
          <span className="site-brand-name">Bulwark</span>
        </a>

        {mode === "landing" ? (
          <nav className="site-nav" aria-label="Landing sections">
            <a href="#replay" onClick={(e) => scrollToSection(e, "replay")}>
              Replay
            </a>
            <a href="#incident" onClick={(e) => scrollToSection(e, "incident")}>
              What happened
            </a>
            <a
              href="#how-it-works"
              onClick={(e) => scrollToSection(e, "how-it-works")}
            >
              How it works
            </a>
            <a href="#results" onClick={(e) => scrollToSection(e, "results")}>
              Results
            </a>
            <a
              href="#limitations"
              onClick={(e) => scrollToSection(e, "limitations")}
            >
              Limitations
            </a>
            <a href="#/app" className="site-nav-cta">
              Open dashboard
            </a>
            <a href={GITHUB_URL} target="_blank" rel="noreferrer">
              Code
            </a>
          </nav>
        ) : (
          <nav className="site-nav" aria-label="Dashboard sections">
            <button
              type="button"
              className={`site-nav-btn ${activeTab === "oracle" ? "active" : ""}`}
              onClick={() => onSelectTab?.("oracle")}
            >
              Live price
            </button>
            <button
              type="button"
              className={`site-nav-btn ${activeTab === "replay" ? "active" : ""}`}
              onClick={() => onSelectTab?.("replay")}
            >
              Attack replay
            </button>
            <button
              type="button"
              className={`site-nav-btn ${activeTab === "shield" ? "active" : ""}`}
              onClick={() => onSelectTab?.("shield")}
            >
              Auto-repay shield
            </button>
            <a href="#/" className="site-nav-link">
              Overview
            </a>
            {onStartTour && (
              <button
                type="button"
                className="btn-ghost small"
                onClick={onStartTour}
              >
                Take the tour
              </button>
            )}
            {onRefresh && (
              <button
                type="button"
                className="btn-ghost small"
                onClick={onRefresh}
                disabled={refreshDisabled}
              >
                Refresh
              </button>
            )}
          </nav>
        )}
      </div>
    </header>
  );
}
