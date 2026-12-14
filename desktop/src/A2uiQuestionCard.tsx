import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { DecisionPages, focusDecisionField } from "./DecisionPages";
import { Check, CheckCircle2, RotateCcw, X } from "lucide-react";
import "./a2uiQuestionCard.css";

export interface A2uiQuestionOption {
  id: string;
  label: string;
  description?: string;
  badge?: string;
}

export interface A2uiQuestionItem {
  id: string;
  prompt: string;
  description?: string;
  options: A2uiQuestionOption[];
  allowCustom?: boolean;
  customPlaceholder?: string;
  skippable?: boolean;
}

export interface A2uiQuestionAnswer {
  optionId?: string;
  customText?: string;
}

export type A2uiQuestionAnswersMap = Record<string, A2uiQuestionAnswer>;

export interface A2uiQuestionCardProps {
  context?: ReactNode;
  id: string;
  questions: A2uiQuestionItem[];
  activeIndex: number;
  answers: A2uiQuestionAnswersMap;
  hasAnswers?: boolean;
  status?: string;
  allowSkip?: boolean;
  allowDismiss?: boolean;
  backLabel?: string;
  skipLabel?: string;
  continueLabel?: string;
  submitLabel?: string;
  submittedTitle?: string;
  submittedSubtitle?: string;
  disabled?: boolean;
  busy?: boolean;
  preview?: boolean;
  previewResetKey?: string | number;
  ariaLabel?: string;
  style?: CSSProperties;
  onStepChange: (nextIndex: number) => void;
  onAnswersChange: (nextAnswers: A2uiQuestionAnswersMap) => void;
  onSubmit: (answers: A2uiQuestionAnswersMap) => void;
  onDismiss?: () => void;
  onResetPreview?: () => void;
}

function isQuestionAnswered(answer: A2uiQuestionAnswer | undefined): boolean {
  if (!answer) return false;
  if (typeof answer.optionId === "string" && answer.optionId.trim().length > 0) return true;
  if (typeof answer.customText === "string" && answer.customText.trim().length > 0) return true;
  return false;
}

function formatAnswerLabel(q: A2uiQuestionItem, answer: A2uiQuestionAnswer | undefined): string {
  if (!answer) return "Skipped";
  if (answer.optionId) {
    const opt = q.options.find((o) => o.id === answer.optionId);
    if (opt) return opt.label;
  }
  if (answer.customText && answer.customText.trim()) return answer.customText.trim();
  return "Skipped";
}

export default function A2uiQuestionCard({
  context,
  id,
  questions,
  activeIndex,
  answers,
  hasAnswers = true,
  status = "pending",
  allowSkip = true,
  allowDismiss = false,
  backLabel = "Back",
  skipLabel = "Skip",
  continueLabel = "Continue",
  submitLabel = "Send",
  submittedTitle = "Answers sent",
  submittedSubtitle,
  disabled = false,
  busy = false,
  preview = false,
  previewResetKey = 0,
  ariaLabel,
  style,
  onStepChange,
  onAnswersChange,
  onSubmit,
  onDismiss,
  onResetPreview,
}: A2uiQuestionCardProps) {
  const reactId = useId();
  const safeTotal = questions.length;
  const clampedStep = safeTotal > 0 ? Math.max(0, Math.min(safeTotal - 1, activeIndex)) : 0;
  const current = safeTotal > 0 ? questions[clampedStep] : null;

  const [customFocused, setCustomFocused] = useState(false);

  const pendingFocusRef = useRef(false);
  const radioRefs = useRef<Array<HTMLInputElement | null>>([]);
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const stepButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    pendingFocusRef.current = false;
  }, [previewResetKey]);

  const normalizedStatus = status.trim().toLowerCase();
  const isSubmitted = normalizedStatus === "submitted";
  const isDismissed = normalizedStatus === "dismissed";

  useEffect(() => {
    if (!pendingFocusRef.current || isSubmitted || isDismissed || !current) return;
    pendingFocusRef.current = false;
    const ans = answers[current.id];
    const focusTarget = () => {
      if (ans?.customText && ans.customText.trim() && !ans.optionId && customInputRef.current) {
        focusDecisionField(customInputRef.current);
        return;
      }
      const pickedIdx = ans?.optionId ? current.options.findIndex((o) => o.id === ans.optionId) : -1;
      const targetIdx = pickedIdx >= 0 ? pickedIdx : 0;
      const el = radioRefs.current[targetIdx] ?? customInputRef.current;
      focusDecisionField(el);
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      const frame = window.requestAnimationFrame(focusTarget);
      return () => window.cancelAnimationFrame(frame);
    } else {
      focusTarget();
    }
  }, [clampedStep, current?.id, isSubmitted, isDismissed]);

  if (safeTotal === 0 || !current) return null;

  const titleId = `${reactId}-title-${clampedStep}`;
  const descId = `${reactId}-desc-${clampedStep}`;
  const radioGroupName = `${reactId}-q-${id}-${current.id}`;
  const currentAnswer = answers[current.id];
  const currentAnswered = isQuestionAnswered(currentAnswer);
  const isFirstStep = clampedStep === 0;
  const isLastStep = clampedStep === safeTotal - 1;
  const canSkipCurrent = allowSkip && current.skippable !== false;

  const skippedIndices: number[] = [];
  for (let i = 0; i < safeTotal - 1; i += 1) {
    if (!isQuestionAnswered(answers[questions[i].id])) skippedIndices.push(i);
  }
  const skippedCount = skippedIndices.length;

  const goToStep = (nextIdx: number) => {
    const bounded = Math.max(0, Math.min(safeTotal - 1, nextIdx));
    if (bounded === clampedStep) return;
    pendingFocusRef.current = true;
    onStepChange(bounded);
  };

  const selectOption = (optionId: string) => {
    if (disabled || busy) return;
    const next: A2uiQuestionAnswersMap = {
      ...answers,
      [current.id]: { optionId },
    };
    onAnswersChange(next);
  };

  const updateCustomText = (value: string) => {
    if (disabled || busy) return;
    const next: A2uiQuestionAnswersMap = { ...answers };
    if (value.length > 0) {
      next[current.id] = { customText: value };
    } else if (next[current.id]?.customText !== undefined && !next[current.id]?.optionId) {
      delete next[current.id];
    }
    onAnswersChange(next);
  };

  const handleContinueOrSubmit = () => {
    if (disabled || busy || !currentAnswered) return;
    if (!isLastStep) {
      goToStep(clampedStep + 1);
      return;
    }
    onSubmit(answers);
  };

  const handleBack = () => {
    if (disabled || busy || isFirstStep) return;
    goToStep(clampedStep - 1);
  };

  const handleSkip = () => {
    if (disabled || busy || !canSkipCurrent) return;
    const next: A2uiQuestionAnswersMap = { ...answers };
    delete next[current.id];
    onAnswersChange(next);
    if (!isLastStep) {
      goToStep(clampedStep + 1);
    } else {
      onSubmit(next);
    }
  };

  const handleDismiss = () => {
    if (disabled || busy) return;
    onDismiss?.();
  };

  const handleStartOver = () => {
    onAnswersChange({});
    pendingFocusRef.current = true;
    onStepChange(0);
    onResetPreview?.();
  };

  const handleRootKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled || busy || isSubmitted || isDismissed) return;
    const target = e.target as HTMLElement | null;
    const inTextInput =
      target?.tagName === "INPUT" && (target as HTMLInputElement).type === "text"
        ? true
        : target?.tagName === "TEXTAREA";

    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      if (currentAnswered) {
        e.preventDefault();
        handleContinueOrSubmit();
      }
      return;
    }

    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      if (inTextInput) {
        if (currentAnswered) {
          e.preventDefault();
          handleContinueOrSubmit();
        }
        return;
      }
      if (target?.tagName === "INPUT" && (target as HTMLInputElement).type === "radio") {
        if (currentAnswered) {
          e.preventDefault();
          handleContinueOrSubmit();
        }
        return;
      }
    }

    if (target instanceof HTMLInputElement && target.type === "radio" && ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(e.key)) {
      e.preventDefault();
      const delta = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
      const idx = (radioRefs.current.indexOf(target) + delta + current.options.length) % current.options.length;
      selectOption(current.options[idx].id);
      focusDecisionField(radioRefs.current[idx]);
    }
    if (!inTextInput && !e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < current.options.length) {
        e.preventDefault();
        const opt = current.options[idx];
        selectOption(opt.id);
        focusDecisionField(radioRefs.current[idx]);
      }
    }
  };

  const handleStepKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    let targetIdx = -1;
    if (e.key === "ArrowRight") targetIdx = (idx + 1) % safeTotal;
    else if (e.key === "ArrowLeft") targetIdx = (idx - 1 + safeTotal) % safeTotal;
    else if (e.key === "Home") targetIdx = 0;
    else if (e.key === "End") targetIdx = safeTotal - 1;
    if (targetIdx >= 0) {
      e.preventDefault();
      goToStep(targetIdx);
      stepButtonRefs.current[targetIdx]?.focus();
    }
  };

  if (isDismissed) {
    return (
      <div
        className="a2ui-question-card is-dismissed"
        data-slot="root"
        data-dismissed="true"
        role="group"
        aria-label={ariaLabel || "Dismissed questions"}
        style={style}
      >
        <div className="a2ui-qc-status-row">
          <span className="a2ui-qc-status-copy">Dismissed</span>
          {preview && (
            <button type="button" className="a2ui-qc-btn a2ui-qc-btn-ghost" onClick={handleStartOver}>
              <RotateCcw size={12} aria-hidden="true" />
              Start over
            </button>
          )}
        </div>
      </div>
    );
  }

  if (isSubmitted) {
    return (
      <div
        className="a2ui-question-card is-submitted"
        data-slot="root"
        data-submitted="true"
        role="group"
        aria-label={ariaLabel || submittedTitle}
        style={style}
      >
        <div className="a2ui-qc-submitted-head">
          <span className="a2ui-qc-submitted-badge">
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>{submittedTitle}</span>
          </span>
          {preview && (
            <button type="button" className="a2ui-qc-btn a2ui-qc-btn-ghost" onClick={handleStartOver}>
              <RotateCcw size={12} aria-hidden="true" />
              Start over
            </button>
          )}
        </div>
        {submittedSubtitle && <p className="a2ui-qc-description">{submittedSubtitle}</p>}
        {hasAnswers && <dl className="a2ui-qc-summary">
          {questions.map((q) => {
            const label = formatAnswerLabel(q, answers[q.id]);
            const skipped = label === "Skipped";
            return (
              <div key={q.id} className="a2ui-qc-summary-row">
                <dt className="a2ui-qc-summary-q">{q.prompt}</dt>
                <dd className={`a2ui-qc-summary-a${skipped ? " is-skipped" : ""}`}>{label}</dd>
              </div>
            );
          })}
        </dl>}
      </div>
    );
  }

  return (
    <div
      className="a2ui-question-card decision-sheet"
      data-slot="root"
      data-step={clampedStep}
      data-last-step={isLastStep ? "true" : undefined}
      role="group"
      aria-labelledby={titleId}
      aria-describedby={current.description ? descId : undefined}
      onKeyDown={handleRootKeyDown}
      style={style}
    >
      {context}
      <div className="a2ui-qc-header" data-slot="header">
        <div className="a2ui-qc-heading-wrap">
          <div id={titleId} className="a2ui-qc-title" data-slot="title">
            {current.prompt}
          </div>
          {current.description && (
            <p id={descId} className="a2ui-qc-description">
              {current.description}
            </p>
          )}
        </div>
        {allowDismiss && (
          <button
            type="button"
            className="a2ui-qc-dismiss"
            data-slot="dismiss"
            aria-label="Dismiss"
            onClick={handleDismiss}
            disabled={disabled || busy}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="a2ui-qc-content" data-slot="content">
        <DecisionPages key={current.id} label={current.prompt}>
        <div
          data-page-group=""
          className="a2ui-qc-options"
          data-slot="options"
          role="radiogroup"
          aria-labelledby={titleId}
        >
          {current.options.map((opt, idx) => {
            const selected = currentAnswer?.optionId === opt.id;
            const shortcut = idx < 9 ? String(idx + 1) : null;
            return (
              <label
                key={opt.id}
                className={`a2ui-qc-option${selected ? " is-selected" : ""}`}
                data-slot="option"
                data-selected={selected ? "true" : undefined}
                data-option-id={opt.id}
              >
                <input
                  ref={(el) => {
                    radioRefs.current[idx] = el;
                  }}
                  className="a2ui-qc-radio-input"
                  type="radio"
                  name={radioGroupName}
                  value={opt.id}
                  checked={selected}
                  disabled={disabled || busy}
                  onChange={() => selectOption(opt.id)}
                />
                <span className="a2ui-qc-indicator" aria-hidden="true">
                  {selected ? <Check size={11} strokeWidth={2.75} /> : shortcut ? <span className="a2ui-qc-key">{shortcut}</span> : null}
                </span>
                <span className="a2ui-qc-option-body">
                  <span className="a2ui-qc-option-top">
                    <span className="a2ui-qc-option-label">{opt.label}</span>
                    {opt.badge && <span className="a2ui-qc-option-badge">{opt.badge}</span>}
                  </span>
                  {opt.description && <span className="a2ui-qc-option-desc">{opt.description}</span>}
                </span>
              </label>
            );
          })}

          {current.allowCustom && (
            <div
              className={`a2ui-qc-custom${currentAnswer?.customText && !currentAnswer?.optionId ? " is-selected" : ""}${customFocused ? " is-focused" : ""}`}
              data-slot="custom-input"
              data-selected={currentAnswer?.customText && !currentAnswer?.optionId ? "true" : undefined}
            >
              <span className="a2ui-qc-indicator" aria-hidden="true">
                {currentAnswer?.customText && !currentAnswer?.optionId ? (
                  <Check size={11} strokeWidth={2.75} />
                ) : (
                  <span className="a2ui-qc-key">+</span>
                )}
              </span>
              <input
                ref={customInputRef}
                type="text"
                className="a2ui-qc-custom-field"
                value={currentAnswer?.customText ?? ""}
                placeholder={current.customPlaceholder || "Something else…"}
                aria-label={current.customPlaceholder || "Custom answer"}
                disabled={disabled || busy}
                onFocus={() => setCustomFocused(true)}
                onBlur={() => setCustomFocused(false)}
                onChange={(e) => updateCustomText(e.target.value)}
              />
            </div>
          )}
        </div>
        </DecisionPages>
      </div>

      <div className="a2ui-qc-footer" data-slot="footer">
        <div className="a2ui-qc-progress">
          {safeTotal > 1 && (
            <>
              <div className="a2ui-qc-steps" data-slot="steps" role="tablist" aria-label="Questions">
                {questions.map((q, idx) => {
                  const isCurrent = idx === clampedStep;
                  const isAnswered = isQuestionAnswered(answers[q.id]);
                  return (
                    <button
                      key={q.id}
                      ref={(el) => {
                        stepButtonRefs.current[idx] = el;
                      }}
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      aria-label={`Question ${idx + 1} of ${safeTotal}${isAnswered ? ", answered" : ""}`}
                      tabIndex={isCurrent ? 0 : -1}
                      className="a2ui-qc-step-dot"
                      data-slot="step"
                      data-current={isCurrent ? "true" : undefined}
                      data-answered={isAnswered ? "true" : undefined}
                      disabled={disabled || busy}
                      onClick={() => goToStep(idx)}
                      onKeyDown={(e) => handleStepKeyDown(e, idx)}
                    />
                  );
                })}
              </div>
              <span className="a2ui-qc-step-count" data-slot="step-count">
                <span aria-hidden="true">
                  {clampedStep + 1}/{safeTotal}
                </span>
                <span className="a2ui-qc-sr-only" aria-live="polite" aria-atomic="true">
                  Question {clampedStep + 1} of {safeTotal}
                </span>
              </span>
            </>
          )}
          <button
            type="button"
            className="a2ui-qc-skipped"
            data-slot="skipped-count"
            data-last-step={isLastStep ? "true" : undefined}
            data-empty={skippedCount === 0 ? "true" : undefined}
            hidden={!isLastStep || skippedCount === 0}
            disabled={disabled || busy}
            onClick={() => {
              if (skippedIndices.length > 0) goToStep(skippedIndices[0]);
            }}
          >
            {skippedCount} skipped
          </button>
        </div>

        <div className="a2ui-qc-actions" data-slot="actions">
          {!isFirstStep && (
            <button
              type="button"
              className="a2ui-qc-btn a2ui-qc-btn-ghost"
              data-slot="back"
              disabled={disabled || busy}
              onClick={handleBack}
            >
              {backLabel}
            </button>
          )}
          {canSkipCurrent && (
            <button
              type="button"
              className="a2ui-qc-btn a2ui-qc-btn-ghost"
              data-slot="skip"
              disabled={disabled || busy}
              onClick={handleSkip}
            >
              {skipLabel}
            </button>
          )}
          <button
            type="button"
            className="a2ui-qc-btn a2ui-qc-btn-primary"
            data-slot="submit"
            disabled={disabled || busy || !currentAnswered}
            onClick={handleContinueOrSubmit}
          >
            <span className="a2ui-qc-btn-sizer" aria-hidden="true">
              <span>{continueLabel}</span>
              <span>{submitLabel}</span>
            </span>
            <span className="a2ui-qc-btn-label">
              {busy ? "Sending…" : isLastStep ? submitLabel : continueLabel}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
