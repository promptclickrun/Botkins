import type { CSSProperties } from "react";
import { clearSpecularPointer, trackSpecularPointer } from "./LiquidSurface";
import { LiquidOrbLoader, LiquidPulseDots } from "./LiquidLoaders";
import type { LiquidButtonProps, LiquidChipProps, LiquidIconButtonProps } from "./types";

export type WebLiquidButtonProps = LiquidButtonProps & {
  type?: "button" | "submit" | "reset";
  className?: string;
  style?: CSSProperties;
};

export function LiquidButton({
  title,
  onPress,
  variant = "glass",
  size = "md",
  icon,
  trailingIcon,
  loading = false,
  disabled = false,
  wide = false,
  accessibilityLabel,
  testID,
  type = "button",
  className,
  style,
}: WebLiquidButtonProps) {
  const inactive = disabled || loading;

  return (
    <button
      type={type}
      className={"blg-btn" + (className ? " " + className : "")}
      data-variant={variant}
      data-size={size}
      data-wide={wide ? "true" : "false"}
      data-loading={loading ? "true" : "false"}
      data-testid={testID}
      disabled={inactive}
      aria-label={accessibilityLabel ?? title}
      aria-busy={loading || undefined}
      style={style}
      onClick={inactive ? undefined : onPress}
      onPointerMove={inactive ? undefined : trackSpecularPointer}
      onPointerLeave={clearSpecularPointer}
    >
      <span className="blg-btn-content" data-hidden={loading ? "true" : "false"}>
        {icon}
        <span>{title}</span>
        {trailingIcon}
      </span>
      {loading && (
        <span className="blg-btn-loader" aria-hidden="true">
          <LiquidPulseDots delay={0} size={size === "lg" ? "md" : "sm"} label={title} />
        </span>
      )}
    </button>
  );
}

export type WebLiquidIconButtonProps = LiquidIconButtonProps & {
  type?: "button" | "submit" | "reset";
  className?: string;
  style?: CSSProperties;
};

export function LiquidIconButton({
  icon,
  onPress,
  label,
  variant = "glass",
  size = "md",
  loading = false,
  disabled = false,
  badge = false,
  testID,
  type = "button",
  className,
  style,
}: WebLiquidIconButtonProps) {
  const inactive = disabled || loading;

  return (
    <button
      type={type}
      className={"blg-icon-btn" + (className ? " " + className : "")}
      data-variant={variant}
      data-size={size}
      data-testid={testID}
      disabled={inactive}
      aria-label={label}
      aria-busy={loading || undefined}
      title={label}
      style={style}
      onClick={inactive ? undefined : onPress}
      onPointerMove={inactive ? undefined : trackSpecularPointer}
      onPointerLeave={clearSpecularPointer}
    >
      {loading ? <LiquidOrbLoader delay={0} size="sm" label={label} /> : icon}
      {badge && !loading && <span className="blg-icon-badge" aria-hidden="true" />}
    </button>
  );
}

export type WebLiquidChipProps = LiquidChipProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidChip({
  label,
  selected = false,
  onPress,
  icon,
  count,
  disabled = false,
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidChipProps) {
  return (
    <button
      type="button"
      className={"blg-chip" + (className ? " " + className : "")}
      data-selected={selected ? "true" : "false"}
      data-testid={testID}
      disabled={disabled}
      aria-pressed={selected}
      aria-label={accessibilityLabel ?? label}
      style={style}
      onClick={disabled ? undefined : onPress}
    >
      {icon}
      <span>{label}</span>
      {typeof count === "number" && <span className="blg-chip-count">{count}</span>}
    </button>
  );
}
