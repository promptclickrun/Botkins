import type { CSSProperties, PointerEvent } from "react";
import { LIQUID_RADIUS, type LiquidSurfaceProps } from "./types";

export type WebLiquidSurfaceProps = LiquidSurfaceProps & {
  className?: string;
  style?: CSSProperties;
};

/** Pointer-tracked specular highlight without triggering React re-renders. */
export function trackSpecularPointer(event: PointerEvent<HTMLElement>) {
  const el = event.currentTarget;
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.round(event.clientX - rect.left);
  const y = Math.round(event.clientY - rect.top);
  el.style.setProperty("--blg-px", `${x}px`);
  el.style.setProperty("--blg-py", `${y}px`);
  el.style.setProperty("--blg-pointer-on", "1");
}

export function clearSpecularPointer(event: PointerEvent<HTMLElement>) {
  event.currentTarget.style.setProperty("--blg-pointer-on", "0");
}

export function LiquidSurface({
  children,
  material = "regular",
  radius = "lg",
  interactive = false,
  tintColor,
  rim = true,
  opaque = false,
  padding,
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidSurfaceProps) {
  const mergedStyle: CSSProperties = {
    borderRadius: LIQUID_RADIUS[radius],
    ...(padding !== undefined ? { padding } : {}),
    ...(tintColor ? ({ "--blg-tint": tintColor } as CSSProperties) : {}),
    ...style,
  };

  return (
    <div
      className={"blg-surface" + (className ? " " + className : "")}
      data-material={material}
      data-interactive={interactive ? "true" : "false"}
      data-rim={rim ? "true" : "false"}
      data-opaque={opaque ? "true" : "false"}
      data-testid={testID}
      aria-label={accessibilityLabel}
      style={mergedStyle}
      onPointerMove={interactive ? trackSpecularPointer : undefined}
      onPointerLeave={interactive ? clearSpecularPointer : undefined}
    >
      <div className="blg-surface-body">{children}</div>
    </div>
  );
}
