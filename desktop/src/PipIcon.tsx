// Pip, the small robot that stands for workers (subagents and teammates). The phone draws the same
// shape in mobile/src/ui/PipIcon.tsx: a 24 grid at stroke 2.2, as Lucide icons are drawn.
export function PipIcon({ size = 17, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="8.5" width="17" height="12" rx="5.5" />
      <path d="M12 8.5V5.2" />
      <circle cx="12" cy="3.6" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="9" cy="14.5" r="1.45" fill="currentColor" stroke="none" />
      <circle cx="15" cy="14.5" r="1.45" fill="currentColor" stroke="none" />
    </svg>
  );
}
