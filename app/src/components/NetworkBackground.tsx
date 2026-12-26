import { useEffect, useRef } from "react";

interface NetworkBackgroundProps {
  interactive?: boolean;
  dimmed?: boolean;
}

interface NodeDot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
}

export function NetworkBackground({
  interactive = false,
  dimmed = false,
}: NetworkBackgroundProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    const count = Math.max(28, Math.min(72, Math.floor((width * height) / 22000)));
    const nodes: NodeDot[] = Array.from({ length: count }, (_, i) => {
      // Deterministic-feeling spread on initial load
      const rx = ((i * 73) % 100) / 100;
      const ry = ((i * 137) % 100) / 100;
      const angle = ((i * 53) % 360) * (Math.PI / 180);
      const speed = 0.16 + ((i % 5) * 0.04);
      return {
        x: rx * width,
        y: ry * height,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        r: 1.4 + (i % 3) * 0.45,
      };
    });

    const pointer = { x: -9999, y: -9999, active: false };
    const onPointerMove = (e: MouseEvent) => {
      if (!interactive) return;
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.active = true;
    };
    const onPointerLeave = () => {
      pointer.active = false;
    };

    const onResize = () => {
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    };

    window.addEventListener("resize", onResize);
    if (interactive) {
      window.addEventListener("mousemove", onPointerMove, { passive: true });
      window.addEventListener("mouseleave", onPointerLeave);
    }

    const dotAlpha = dimmed ? 0.28 : 0.55;
    const lineAlpha = dimmed ? 0.09 : 0.18;
    const maxDist = 145;

    const drawFrame = () => {
      ctx.clearRect(0, 0, width, height);

      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        if (!reducedMotion) {
          if (interactive && pointer.active) {
            const dx = a.x - pointer.x;
            const dy = a.y - pointer.y;
            const d2 = dx * dx + dy * dy;
            const repelR = 130;
            if (d2 > 1 && d2 < repelR * repelR) {
              const d = Math.sqrt(d2);
              const force = ((repelR - d) / repelR) * 0.45;
              a.x += (dx / d) * force;
              a.y += (dy / d) * force;
            }
          }
          a.x += a.vx;
          a.y += a.vy;
          if (a.x < 0) a.x = width;
          if (a.x > width) a.x = 0;
          if (a.y < 0) a.y = height;
          if (a.y > height) a.y = 0;
        }

        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < maxDist) {
            const alpha = lineAlpha * (1 - dist / maxDist);
            ctx.strokeStyle = `rgba(110, 231, 183, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }

      for (const n of nodes) {
        ctx.fillStyle = `rgba(167, 243, 208, ${dotAlpha})`;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    drawFrame();

    let rafId = 0;
    const loop = () => {
      if (!document.hidden && !reducedMotion) {
        drawFrame();
        rafId = window.requestAnimationFrame(loop);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!reducedMotion && !rafId) {
        rafId = window.requestAnimationFrame(loop);
      }
    };

    if (!reducedMotion) {
      rafId = window.requestAnimationFrame(loop);
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (interactive) {
        window.removeEventListener("mousemove", onPointerMove);
        window.removeEventListener("mouseleave", onPointerLeave);
      }
    };
  }, [interactive, dimmed]);

  return (
    <div
      className={`net-bg ${dimmed ? "net-bg-dim" : ""}`}
      aria-hidden="true"
    >
      <div className="net-bg-grid" />
      <div className="net-bg-glow" />
      <canvas ref={canvasRef} className="net-bg-canvas" />
    </div>
  );
}
