// Pip, the small robot that stands for workers (subagents and teammates). The desktop draws the
// same shape in desktop/src/PipIcon.tsx: a 24 grid at stroke 2.2, as Lucide icons are drawn.
import Svg, { Circle, Path, Rect } from "react-native-svg";

export function PipIcon({ size = 17, color }: { size?: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={3.5} y={8.5} width={17} height={12} rx={5.5} />
      <Path d="M12 8.5V5.2" />
      <Circle cx={12} cy={3.6} r={1.6} fill={color} stroke="none" />
      <Circle cx={9} cy={14.5} r={1.45} fill={color} stroke="none" />
      <Circle cx={15} cy={14.5} r={1.45} fill={color} stroke="none" />
    </Svg>
  );
}
