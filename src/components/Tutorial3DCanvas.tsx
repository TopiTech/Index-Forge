import { useEffect, useRef, useState, useImperativeHandle, forwardRef } from "react";
import { Tutorial3DScene, isWebGLAvailable } from "./Tutorial3DScene";

export interface Tutorial3DCanvasHandle {
  rotateCamera: (deltaTheta: number, deltaPhi: number) => void;
  zoomCamera: (deltaRadius: number) => void;
  resetCamera: () => void;
  toggleAutoRotate: (paused?: boolean) => boolean;
}

export interface Tutorial3DCanvasProps {
  currentStep: number;
  isReducedMotion: boolean;
  isAutoRotatePaused: boolean;
  onToggleAutoRotate?: (paused: boolean) => void;
  sceneDescription?: string;
}

export const Tutorial3DCanvas = forwardRef<Tutorial3DCanvasHandle, Tutorial3DCanvasProps>(
  function Tutorial3DCanvas(
    { currentStep, isReducedMotion, isAutoRotatePaused, onToggleAutoRotate, sceneDescription },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const sceneRef = useRef<Tutorial3DScene | null>(null);

    const [hasWebGL, setHasWebGL] = useState<boolean>(true);
    const [isContextLost, setIsContextLost] = useState<boolean>(false);

    // The scene lifecycle effect runs once, but a restored context needs the
    // *current* step and motion flags: reading the mount-time props rebuilt the
    // scene at a stale step whenever the user had advanced the tutorial first.
    // The mount effect below reads these through the ref as well, so its
    // empty dependency array is complete and needs no lint suppression;
    // prop changes after mount flow through the dedicated sync effects.
    const latestPropsRef = useRef({ currentStep, isReducedMotion, isAutoRotatePaused });
    useEffect(() => {
      latestPropsRef.current = { currentStep, isReducedMotion, isAutoRotatePaused };
    });

    // Pointer drag tracking
    const isDraggingRef = useRef(false);
    const lastPointerPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

    // Expose camera control methods to parent component (for toolbar / keyboard hooks)
    useImperativeHandle(ref, () => ({
      rotateCamera: (deltaTheta: number, deltaPhi: number) => {
        sceneRef.current?.rotateCamera(deltaTheta, deltaPhi);
      },
      zoomCamera: (deltaRadius: number) => {
        sceneRef.current?.zoomCamera(deltaRadius);
      },
      resetCamera: () => {
        sceneRef.current?.resetCamera();
      },
      toggleAutoRotate: (paused?: boolean) => {
        const next = sceneRef.current?.toggleAutoRotate(paused) ?? false;
        onToggleAutoRotate?.(next);
        return next;
      },
    }));

    // Initialize Three.js Scene
    useEffect(() => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      // Probe the canvas the renderer will actually use: the capability that
      // matters is this surface's WebGL2 context, and the context created here
      // is reused by the scene instead of leaking a second one.
      if (!isWebGLAvailable(canvas)) {
        setHasWebGL(false);
        return;
      }

      const rect = container.getBoundingClientRect();
      const initialWidth = Math.max(300, rect.width);
      const initialHeight = Math.max(260, rect.height);

      let sceneInstance: Tutorial3DScene | null = null;
      try {
        sceneInstance = new Tutorial3DScene({
          canvas,
          width: initialWidth,
          height: initialHeight,
          initialStep: latestPropsRef.current.currentStep,
          isReducedMotion: latestPropsRef.current.isReducedMotion,
        });
        sceneInstance.isAutoRotatePaused = latestPropsRef.current.isAutoRotatePaused;
        sceneRef.current = sceneInstance;
      } catch (err) {
        console.warn("Failed to initialize Three.js WebGL scene:", err);
        setHasWebGL(false);
        return;
      }

      // WebGL context loss handling (allows browser to restore context on GPU wake)
      const handleContextLost = (e: Event) => {
        e.preventDefault();
        setIsContextLost(true);
        if (sceneInstance) {
          // Context is already lost by the GPU/browser; keep context restorable.
          sceneInstance.destroy(false);
          sceneInstance = null;
          sceneRef.current = null;
        }
      };

      const handleContextRestored = () => {
        setIsContextLost(false);
        try {
          if (sceneRef.current) {
            // Pass false so we release old Three.js resources without forcing
            // a loss on the freshly restored WebGL2 context.
            sceneRef.current.destroy(false);
            sceneRef.current = null;
          }
          const r = container.getBoundingClientRect();
          const w = Math.max(300, r.width);
          const h = Math.max(260, r.height);
          const latest = latestPropsRef.current;
          sceneInstance = new Tutorial3DScene({
            canvas,
            width: w,
            height: h,
            initialStep: latest.currentStep,
            isReducedMotion: latest.isReducedMotion,
          });
          sceneInstance.isAutoRotatePaused = latest.isAutoRotatePaused;
          sceneRef.current = sceneInstance;
        } catch (err) {
          console.warn("Failed to recreate Three.js WebGL scene after context restore:", err);
          setHasWebGL(false);
        }
      };

      canvas.addEventListener("webglcontextlost", handleContextLost, false);
      canvas.addEventListener("webglcontextrestored", handleContextRestored, false);

      // Resize observer. Capability-safe: runtimes without ResizeObserver
      // fall back to window resize instead of throwing during mount.
      if (typeof ResizeObserver !== "function") {
        const handleWindowResize = (): void => {
          const rect = container.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && sceneRef.current) {
            sceneRef.current.resize(rect.width, rect.height);
          }
        };
        window.addEventListener("resize", handleWindowResize);
        return () => {
          window.removeEventListener("resize", handleWindowResize);
          canvas.removeEventListener("webglcontextlost", handleContextLost);
          canvas.removeEventListener("webglcontextrestored", handleContextRestored);
          sceneRef.current?.destroy();
          sceneRef.current = null;
          sceneInstance = null;
        };
      }
      const resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0 && sceneRef.current) {
            sceneRef.current.resize(width, height);
          }
        }
      });
      resizeObserver.observe(container);

      return () => {
        canvas.removeEventListener("webglcontextlost", handleContextLost);
        canvas.removeEventListener("webglcontextrestored", handleContextRestored);
        resizeObserver.disconnect();
        sceneRef.current?.destroy();
        sceneRef.current = null;
        sceneInstance = null;
      };
    }, []);

    // Sync currentStep
    useEffect(() => {
      if (sceneRef.current) {
        sceneRef.current.setStep(currentStep);
      }
    }, [currentStep]);

    // Sync isReducedMotion
    useEffect(() => {
      if (sceneRef.current) {
        sceneRef.current.setReducedMotion(isReducedMotion);
      }
    }, [isReducedMotion]);

    // Sync isAutoRotatePaused
    useEffect(() => {
      if (sceneRef.current) {
        sceneRef.current.isAutoRotatePaused = isAutoRotatePaused;
      }
    }, [isAutoRotatePaused]);

    // Pointer events for orbit rotation
    const handlePointerDown = (e: React.PointerEvent) => {
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        isDraggingRef.current = true;
      } catch {
        // Inactive pointer (synthetic/fast sequence): stay out of drag mode
        // instead of wedging the canvas dragging until the next pointerup.
        isDraggingRef.current = false;
      }
    };

    const handlePointerMove = (e: React.PointerEvent) => {
      if (!isDraggingRef.current || !sceneRef.current) return;
      const dx = e.clientX - lastPointerPosRef.current.x;
      const dy = e.clientY - lastPointerPosRef.current.y;
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };

      const rotateSpeed = 0.007;
      sceneRef.current.rotateCamera(-dx * rotateSpeed, dy * rotateSpeed);
    };

    const handlePointerUp = (e: React.PointerEvent) => {
      isDraggingRef.current = false;
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        // Safe ignore
      }
    };

    // Wheel event for zoom (only when Ctrl/Cmd is pressed to prevent page scroll hijacking)
    // Attached with { passive: false } to allow preventDefault without console intervention warnings
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const handleWheel = (e: WheelEvent) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          if (!sceneRef.current) return;
          const zoomSpeed = 0.015;
          sceneRef.current.zoomCamera(e.deltaY * zoomSpeed);
        }
      };

      container.addEventListener("wheel", handleWheel, { passive: false });
      return () => {
        container.removeEventListener("wheel", handleWheel);
      };
    }, []);

    // Keyboard support on the canvas element itself
    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (!sceneRef.current) return;
      const step = 0.08;
      switch (e.key) {
        case "ArrowUp":
        case "w":
        case "W":
          e.preventDefault();
          sceneRef.current.rotateCamera(0, step);
          break;
        case "ArrowDown":
        case "s":
        case "S":
          e.preventDefault();
          sceneRef.current.rotateCamera(0, -step);
          break;
        case "ArrowLeft":
        case "a":
        case "A":
          e.preventDefault();
          sceneRef.current.rotateCamera(step, 0);
          break;
        case "ArrowRight":
        case "d":
        case "D":
          e.preventDefault();
          sceneRef.current.rotateCamera(-step, 0);
          break;
        case "+":
        case "=":
          e.preventDefault();
          sceneRef.current.zoomCamera(-1.2);
          break;
        case "-":
        case "_":
          e.preventDefault();
          sceneRef.current.zoomCamera(1.2);
          break;
        case "r":
        case "R":
          e.preventDefault();
          sceneRef.current.resetCamera();
          break;
        case " ": {
          e.preventDefault();
          const nextPaused = sceneRef.current.toggleAutoRotate();
          onToggleAutoRotate?.(nextPaused);
          break;
        }
      }
    };

    return (
      <div
        ref={containerRef}
        className="tutorial-3d-container"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        role="region"
        aria-roledescription="インタラクティブビジュアライザー"
        aria-label={`IndexForge チュートリアルビジュアル。矢印キーで視点回転、+/-またはCtrl+スクロールでズーム可能。${sceneDescription || ""}`}
      >
        {hasWebGL ? (
          <>
            <canvas
              ref={canvasRef}
              className="tutorial-3d-canvas"
              style={isContextLost ? { display: "none" } : undefined}
              aria-hidden="true"
            />
            {isContextLost && (
              <div className="tutorial-3d-fallback" role="img" aria-label="グラフィックス一時停止">
                <div className="fallback-glow-orb" />
                <div className="fallback-grid" />
                <div className="fallback-content">
                  <span className="badge badge-subtle mono tiny">GPU RECONNECTING</span>
                  <p className="muted tiny" style={{ marginTop: 8 }}>
                    グラフィックスコンテキストの復帰を待機しています...
                  </p>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="tutorial-3d-fallback" role="img" aria-label="グラフィックス代替プレビュー">
            <div className="fallback-glow-orb" />
            <div className="fallback-grid" />
            <div className="fallback-content">
              <span className="badge badge-subtle mono tiny">2D FALLBACK MODE</span>
              <p className="muted tiny" style={{ marginTop: 8 }}>
                WebGLが利用できない環境のため、最適化された2Dモードで表示しています。
              </p>
            </div>
          </div>
        )}

        {/* Visual prompt for interactive canvas */}
        <div className="tutorial-3d-hint" aria-hidden="true">
          <span>ドラッグまたは矢印キーで視点操作 (Ctrl+スクロールでズーム)</span>
        </div>
      </div>
    );
  },
);
