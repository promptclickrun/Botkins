// One plain row of a Face page: an icon or face, a title, a quiet line, and what it leads to.

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

export function FaceRow({ icon, title, sub, value, time, unread, chevron, danger, disabled, className, onClick, "data-item": item }: {
  icon?: ReactNode;
  title: string;
  sub?: ReactNode;
  /** What it is set to now, at the row's end. */
  value?: string;
  time?: string;
  unread?: boolean;
  chevron?: boolean;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
  onClick: () => void;
  "data-item"?: string;
}) {
  return (
    <button type="button" className={"face-row" + (danger ? " danger" : "") + (className ? " " + className : "")} disabled={disabled} onClick={onClick} data-item={item}>
      {icon && <span className="face-row-icon" aria-hidden="true">{icon}</span>}
      <span className="face-row-main">
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </span>
      {value && <span className="face-row-value">{value}</span>}
      {time && <time>{time}</time>}
      {unread && <i className="face-row-dot" role="img" aria-label="New" />}
      {chevron && <ChevronRight size={18} className="face-row-chevron" aria-hidden="true" />}
    </button>
  );
}
