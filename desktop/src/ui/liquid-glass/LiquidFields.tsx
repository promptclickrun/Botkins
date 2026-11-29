import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Search, X } from "lucide-react";
import { LiquidOrbLoader } from "./LiquidLoaders";
import type { LiquidFieldProps, LiquidSearchFieldProps } from "./types";

export type WebLiquidFieldProps = LiquidFieldProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidField({
  label,
  value,
  onChangeText,
  placeholder,
  error,
  hint,
  leadingIcon,
  trailingAction,
  clearable = false,
  multiline = false,
  disabled = false,
  secureTextEntry = false,
  maxLength,
  onSubmitEditing,
  onFocus,
  onBlur,
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidFieldProps) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [shaking, setShaking] = useState(false);
  const prevError = useRef<string | undefined>(error);

  useEffect(() => {
    if (error && error !== prevError.current) {
      setShaking(true);
      const timer = setTimeout(() => setShaking(false), 360);
      prevError.current = error;
      return () => clearTimeout(timer);
    }
    prevError.current = error;
  }, [error]);

  const floated = focused || value.length > 0;
  const showClear = clearable && value.length > 0 && !disabled;
  const metaId = error || hint ? `${id}-meta` : undefined;

  const sharedInputProps = {
    id,
    className: "blg-input",
    value,
    disabled,
    maxLength,
    placeholder: label && !floated ? undefined : placeholder,
    "aria-label": accessibilityLabel ?? label ?? placeholder,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": metaId,
    onFocus: () => {
      setFocused(true);
      onFocus?.();
    },
    onBlur: () => {
      setFocused(false);
      onBlur?.();
    },
  };

  return (
    <div className={"blg-field-wrap" + (className ? " " + className : "")} data-testid={testID} style={style}>
      <div
        className="blg-field-shell"
        data-focused={focused ? "true" : "false"}
        data-error={error ? "true" : "false"}
        data-shake={shaking ? "true" : "false"}
        data-disabled={disabled ? "true" : "false"}
        data-multiline={multiline ? "true" : "false"}
        data-has-label={label ? "true" : "false"}
      >
        {leadingIcon && <span className="blg-field-leading">{leadingIcon}</span>}
        <div className="blg-field-inner">
          {label && (
            <label htmlFor={id} className="blg-field-label" data-floated={floated ? "true" : "false"}>
              {label}
            </label>
          )}
          {multiline ? (
            <textarea
              {...sharedInputProps}
              rows={3}
              onChange={(event) => onChangeText(event.target.value)}
            />
          ) : (
            <input
              {...sharedInputProps}
              type={secureTextEntry ? "password" : "text"}
              onChange={(event) => onChangeText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") onSubmitEditing?.();
              }}
            />
          )}
        </div>
        {showClear && (
          <button
            type="button"
            className="blg-clear-btn"
            aria-label="Clear text"
            onClick={() => onChangeText("")}
          >
            <X size={12} strokeWidth={2.5} aria-hidden="true" />
          </button>
        )}
        {trailingAction}
      </div>
      {(error || hint) && (
        <span
          id={metaId}
          className="blg-field-meta"
          data-error={error ? "true" : "false"}
          role={error ? "alert" : undefined}
        >
          {error || hint}
        </span>
      )}
    </div>
  );
}

export type WebLiquidSearchFieldProps = LiquidSearchFieldProps & {
  className?: string;
  style?: CSSProperties;
};

export function LiquidSearchField({
  value,
  onChangeText,
  placeholder = "Search",
  loading = false,
  disabled = false,
  onSubmit,
  onClear,
  accessibilityLabel,
  testID,
  className,
  style,
}: WebLiquidSearchFieldProps) {
  const [focused, setFocused] = useState(false);

  return (
    <div
      className={"blg-field-shell blg-search-shell" + (className ? " " + className : "")}
      data-focused={focused ? "true" : "false"}
      data-disabled={disabled ? "true" : "false"}
      data-testid={testID}
      style={style}
    >
      <span className="blg-field-leading" aria-hidden="true">
        {loading ? (
          <LiquidOrbLoader delay={0} size="sm" label="Searching" />
        ) : (
          <Search size={15} strokeWidth={2.2} />
        )}
      </span>
      <div className="blg-field-inner">
        <input
          type="search"
          className="blg-input"
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={accessibilityLabel ?? placeholder}
          onChange={(event) => onChangeText(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onSubmit?.();
            if (event.key === "Escape" && value) {
              onChangeText("");
              onClear?.();
            }
          }}
        />
      </div>
      {value.length > 0 && !disabled && (
        <button
          type="button"
          className="blg-clear-btn"
          aria-label="Clear search"
          onClick={() => {
            onChangeText("");
            onClear?.();
          }}
        >
          <X size={12} strokeWidth={2.5} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
