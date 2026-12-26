import { useEffect, useRef } from "react";
import { DashboardTab } from "./TopBar";

export interface TourStep {
  title: string;
  body: string;
  tab: DashboardTab;
  targetId: string;
}

export const TOUR_STEPS: TourStep[] = [
  {
    title: "1. Normal price",
    body: "Bulwark reads multiple upstream feeds, normalizes decimals and timestamps, and publishes a consensus price with a GREEN, AMBER, or RED status.",
    tab: "oracle",
    targetId: "tour-live-price",
  },
  {
    title: "2. Attack demo",
    body: "When the local keeper server is running on a demo attack asset, you can trigger a 100x spike or -45% drop. When offline, this panel links directly to the saved testnet replay.",
    tab: "oracle",
    targetId: "tour-attack-demo",
  },
  {
    title: "3. Rejected outlier",
    body: "In Scenario S1, chaos_feed spikes tUSTRY to $107.00 and stops at the Outlier checkpoint. Reference feeds at $1.06 hold consensus at $1.06 (AMBER).",
    tab: "replay",
    targetId: "tour-tunnel",
  },
  {
    title: "4. Pool A vs Pool B",
    body: "Stock Pool A accepts the spike and lends $939,141.68 against $13,783 collateral. Bulwark Pool B rejects the oversized borrow (#1205) and allows a legitimate $9,000 borrow.",
    tab: "replay",
    targetId: "tour-pools",
  },
  {
    title: "5. Auto-repay shield",
    body: "During an honest market crash, permissionless keepers call defend() on a user's Shield account to repay debt within a rolling 24-hour spend cap.",
    tab: "shield",
    targetId: "tour-shield",
  },
];

interface GuidedTourProps {
  open: boolean;
  stepIndex: number;
  onStepChange: (nextIndex: number) => void;
  onSelectTab: (tab: DashboardTab) => void;
  onClose: () => void;
}

export function GuidedTour({
  open,
  stepIndex,
  onStepChange,
  onSelectTab,
  onClose,
}: GuidedTourProps) {
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);
  const step = TOUR_STEPS[stepIndex] ?? TOUR_STEPS[0];

  useEffect(() => {
    if (!open) return;
    onSelectTab(step.tab);

    const scrollTimer = window.setTimeout(() => {
      const el = document.getElementById(step.targetId);
      if (el) {
        const reduced =
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        el.scrollIntoView({
          behavior: reduced ? "auto" : "smooth",
          block: "center",
        });
        el.classList.add("tour-highlight");
      }
      nextBtnRef.current?.focus();
    }, 80);

    return () => {
      window.clearTimeout(scrollTimer);
      const el = document.getElementById(step.targetId);
      el?.classList.remove("tour-highlight");
    };
  }, [open, stepIndex, step.tab, step.targetId, onSelectTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const isFirst = stepIndex === 0;
  const isLast = stepIndex === TOUR_STEPS.length - 1;

  return (
    <div
      className="tour-dock"
      role="dialog"
      aria-modal="false"
      aria-label={`Guided tour: ${step.title}`}
    >
      <div className="tour-head">
        <span className="eyebrow">
          Guided tour · Step {stepIndex + 1} of {TOUR_STEPS.length}
        </span>
        <button
          type="button"
          className="btn-ghost small"
          onClick={onClose}
        >
          Skip
        </button>
      </div>
      <h3 className="tour-title">{step.title}</h3>
      <p className="tour-body">{step.body}</p>
      <div className="tour-actions">
        <button
          type="button"
          className="btn-ghost small"
          onClick={() => onStepChange(stepIndex - 1)}
          disabled={isFirst}
        >
          Back
        </button>
        <button
          ref={nextBtnRef}
          type="button"
          className="btn-ghost small tour-next"
          onClick={() => (isLast ? onClose() : onStepChange(stepIndex + 1))}
        >
          {isLast ? "Finish" : "Next →"}
        </button>
      </div>
    </div>
  );
}
