import { useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { DecisionPages, focusDecisionField } from "./DecisionPages";
import { Check, CheckCircle2, RotateCcw } from "lucide-react";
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

function formatAnswerLabel(q: A2uiQuestionItem, answer: A2uiQuestionAnswer | undefined): string {
  const option = q.options.find((o) => o.id === answer?.optionId);
  return option?.label || answer?.customText?.trim() || "Skipped";
}

export default function A2uiQuestionCard(props: A2uiQuestionCardProps) {
  const {
    context,
    questions,
    answers,
    hasAnswers = true,
    status = "pending",
    allowSkip = true,
    allowDismiss = false,
    skipLabel = "Skip",
    submitLabel = "Send",
    submittedTitle = "Answers sent",
    submittedSubtitle,
    disabled,
    busy,
    preview,
    ariaLabel,
    style,
    onStepChange,
    onAnswersChange,
    onSubmit,
    onDismiss,
    onResetPreview,
  } = props;
  const reactId = useId();
  const groups = useRef<Array<HTMLDivElement | null>>([]);
  const [validate, setValidate] = useState(false);
  if (!questions.length) return null;

  const normalizedStatus = status.trim().toLowerCase();
  const isSubmitted = normalizedStatus === "submitted";
  const isDismissed = normalizedStatus === "dismissed";
  const startOver = preview && (
    <button
      type="button"
      className="a2ui-qc-btn a2ui-qc-btn-ghost"
      onClick={() => {
        setValidate(false);
        onAnswersChange({});
        onStepChange(0);
        onResetPreview?.();
      }}
    >
      <RotateCcw size={12} aria-hidden="true" />
      Start over
    </button>
  );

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
          {startOver}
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
          {startOver}
        </div>
        {submittedSubtitle && <p className="a2ui-qc-description">{submittedSubtitle}</p>}
        {hasAnswers && (
          <dl className="a2ui-qc-summary">
            {questions.map((q) => {
              const label = formatAnswerLabel(q, answers[q.id]);
              return (
                <div key={q.id} className="a2ui-qc-summary-row">
                  <dt className="a2ui-qc-summary-q">{q.prompt}</dt>
                  <dd className={`a2ui-qc-summary-a${label === "Skipped" ? " is-skipped" : ""}`}>{label}</dd>
                </div>
              );
            })}
          </dl>
        )}
      </div>
    );
  }

  const locked = disabled || busy;
  const many = questions.length > 1;
  const canSkip = (q: A2uiQuestionItem) => allowSkip && q.skippable !== false;
  const value = (q: A2uiQuestionItem) => {
    const answer = answers[q.id];
    if (q.options.some((opt) => opt.id === answer?.optionId)) return { optionId: answer.optionId };
    if (q.allowCustom && answer?.customText?.trim()) return { customText: answer.customText };
    return undefined;
  };
  const missing = questions.findIndex((q) => !canSkip(q) && !value(q));
  const update = (q: A2uiQuestionItem, answer?: A2uiQuestionAnswer) => {
    if (locked) return;
    const next = { ...answers };
    if (answer) next[q.id] = answer;
    else delete next[q.id];
    onAnswersChange(next);
  };
  const focusQuestion = (index: number) => {
    const group = groups.current[index];
    focusDecisionField(group?.querySelector<HTMLInputElement>("input:checked") ?? group?.querySelector("input"));
  };
  const submit = () => {
    if (locked || (!many && !value(questions[0]))) return;
    if (missing >= 0) {
      setValidate(true);
      focusQuestion(missing);
      return;
    }
    onSubmit(
      Object.fromEntries(
        questions.flatMap((q) => {
          const answer = value(q);
          return answer ? [[q.id, answer]] : [];
        }),
      ),
    );
  };
  const handleKey = (e: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (locked || e.nativeEvent.isComposing) return;
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (e.key === "Enter" && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey || index === questions.length - 1) submit();
      else focusQuestion(index + 1);
    } else if (target.type === "radio" && !e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const radio = e.currentTarget.querySelectorAll<HTMLInputElement>('input[type="radio"]')[Number(e.key) - 1];
      if (radio) {
        e.preventDefault();
        radio.click();
        focusDecisionField(radio);
      }
    }
  };

  const label = ariaLabel || (many ? "Questions" : questions[0].prompt);
  return (
    <div className="a2ui-question-card decision-sheet" data-slot="root" role="group" aria-label={label} style={style}>
      {context}
      <DecisionPages label={label} key={props.previewResetKey}>
        {questions.map((q, index) => {
          const titleId = `${reactId}-title-${index}`;
          const descId = `${reactId}-desc-${index}`;
          const answer = answers[q.id];
          const custom = !!answer?.customText?.trim() && !answer.optionId;
          return (
            <div
              key={q.id}
              className="a2ui-qc-question"
              role="group"
              aria-labelledby={titleId}
              aria-describedby={q.description ? descId : undefined}
              ref={(el) => {
                groups.current[index] = el;
              }}
              onKeyDown={(e) => handleKey(e, index)}
            >
              <div className="a2ui-qc-header" data-slot="header">
                <div className="a2ui-qc-heading-wrap">
                  <div id={titleId} className="a2ui-qc-title" data-slot="title">
                    {q.prompt}
                  </div>
                  {q.description && (
                    <p id={descId} className="a2ui-qc-description">
                      {q.description}
                    </p>
                  )}
                  {validate && missing === index && <small role="alert">Answer this question before sending.</small>}
                </div>
                {many &&
                  canSkip(q) &&
                  (answer ? (
                    <button
                      type="button"
                      className="a2ui-qc-btn a2ui-qc-btn-ghost"
                      data-slot="skip"
                      disabled={locked}
                      onClick={() => {
                        update(q);
                        focusQuestion(index);
                      }}
                    >
                      {skipLabel}
                    </button>
                  ) : (
                    <small className="a2ui-qc-description">Optional</small>
                  ))}
              </div>
              <div data-page-group="" className="a2ui-qc-options" data-slot="options" role="radiogroup" aria-labelledby={titleId}>
                {q.options.map((opt, idx) => {
                  const selected = answer?.optionId === opt.id;
                  return (
                    <label
                      key={opt.id}
                      className={`a2ui-qc-option${selected ? " is-selected" : ""}`}
                      data-slot="option"
                      data-selected={selected ? "true" : undefined}
                      data-option-id={opt.id}
                    >
                      <input
                        className="a2ui-qc-radio-input"
                        type="radio"
                        name={`${reactId}-q-${index}`}
                        value={opt.id}
                        checked={selected}
                        disabled={locked}
                        onChange={() => update(q, { optionId: opt.id })}
                      />
                      <span className="a2ui-qc-indicator" aria-hidden="true">
                        {selected ? <Check size={11} strokeWidth={2.75} /> : idx < 9 && <span className="a2ui-qc-key">{idx + 1}</span>}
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
              </div>
              {q.allowCustom && (
                <label
                  className={`a2ui-qc-custom${custom ? " is-selected" : ""}`}
                  data-slot="custom-input"
                  data-selected={custom ? "true" : undefined}
                >
                  <span className="a2ui-qc-indicator" aria-hidden="true">
                    {custom ? <Check size={11} strokeWidth={2.75} /> : <span className="a2ui-qc-key">+</span>}
                  </span>
                  <input
                    type="text"
                    className="a2ui-qc-custom-field"
                    value={answer?.customText ?? ""}
                    placeholder={q.customPlaceholder || "Something else…"}
                    aria-label={q.customPlaceholder || "Custom answer"}
                    disabled={locked}
                    onChange={(e) => update(q, e.target.value ? { customText: e.target.value } : undefined)}
                  />
                </label>
              )}
            </div>
          );
        })}
      </DecisionPages>
      <div className="a2ui-qc-actions" data-slot="actions">
        {allowDismiss && (
          <button type="button" className="a2ui-qc-btn a2ui-qc-btn-ghost" data-slot="dismiss" disabled={locked} onClick={onDismiss}>
            Dismiss
          </button>
        )}
        {!many && canSkip(questions[0]) && (
          <button
            type="button"
            className="a2ui-qc-btn a2ui-qc-btn-ghost"
            data-slot="skip"
            disabled={locked}
            onClick={() => {
              onAnswersChange({});
              onSubmit({});
            }}
          >
            {skipLabel}
          </button>
        )}
        <button
          type="button"
          className="a2ui-qc-btn a2ui-qc-btn-primary"
          data-slot="submit"
          disabled={locked || (!many && !value(questions[0]))}
          onClick={submit}
        >
          <span className="a2ui-qc-btn-label">{busy ? "Sending…" : submitLabel}</span>
        </button>
      </div>
    </div>
  );
}
