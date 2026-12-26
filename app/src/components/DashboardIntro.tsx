interface DashboardIntroProps {
  onSeeAttackBlocked: () => void;
}

export function DashboardIntro({ onSeeAttackBlocked }: DashboardIntroProps) {
  return (
    <section className="dash-intro" aria-label="Introduction">
      <div className="dash-intro-lines">
        <span>Bulwark protects Blend lending pools.</span>
        <span>One manipulated feed can let someone over-borrow.</span>
        <span>
          Bulwark rejects outliers and returns no price when too few sources
          agree.
        </span>
      </div>
      <button
        type="button"
        className="btn-ghost"
        onClick={onSeeAttackBlocked}
      >
        See the attack blocked →
      </button>
    </section>
  );
}
