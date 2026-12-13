// The workflow as a canvas: drag with one finger to move around, pinch to zoom, hold a step to move it.
// Edges are SVG under the steps. A plus at each way out adds a step there.
import { BellOff, LocateFixed, Minus, Plus, Rows3, TriangleAlert } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { type LayoutChangeEvent, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture, usePinchGesture, useSimultaneousGestures, useTapGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Path, Text as SvgText } from "react-native-svg";
import type { WorkflowNode } from "@/link/types";
import { EDGE_SWIPE_ZONE, edgeSafeHitSlop, Glass, haptic, IconButton, isInEdgeZone, radius, space, T, Tap, tint, useTheme } from "@/ui";
import type { NodeFieldAnalysis } from "./fields";
import { BRANCH_LABEL, type Branch, branchesOf, branchOf, bounds, credentialBadgeText, type Graph, NODE_H, NODE_W, summary } from "./graph";
import { iconFor, useKindColor } from "./parts";

type Props = {
  graph: Graph;
  analysis: Record<string, NodeFieldAnalysis>;
  /** "across" in landscape, "down" in portrait: where the plus sits and how Tidy lays steps out. */
  direction: "across" | "down";
  botName: (id?: string, name?: string) => string | undefined;
  editable: boolean;
  onOpen: (id: string) => void;
  onAdd: (from: string, branch: Branch) => void;
  onMove: (id: string, position: { x: number; y: number }) => void;
  onTidy: () => void;
};

const MIN_SCALE = 0.35;
const MAX_SCALE = 2;
const PAD = 120;
const CANVAS_SPRING = { damping: 24, stiffness: 260, mass: 0.9 };

export function Canvas({ graph: saved, analysis, direction, botName, editable, onOpen, onAdd, onMove, onTidy }: Props) {
  const { colors, type } = useTheme();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  // Keep stored positions in graph units. Stretch only the display, including edges and drop offsets.
  const textScale = Math.min(1.35, Math.max(1, fontScale));
  const nodeHeight = Math.max(NODE_H, 2 * space.sm + 3 + 6 + Math.ceil(type.footnote.lineHeight * textScale) + 2 * Math.ceil(type.caption.lineHeight * textScale));
  const stretch = nodeHeight / NODE_H;
  const graph = useMemo(() => ({ ...saved, nodes: saved.nodes.map(n => ({ ...n, position: { ...n.position, y: n.position.y * stretch } })) }), [saved, stretch]);
  const [view, setView] = useState({ w: 0, h: 0 });
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const start = useSharedValue({ x: 0, y: 0, scale: 1 });
  const dragging = useSharedValue(false);
  // Active drag offset lives on a UI-thread SharedValue (zero JS re-renders during drag).
  const dragId = useSharedValue<string | null>(null);
  const dragOffset = useSharedValue({ dx: 0, dy: 0 });
  const [isDraggingNode, setIsDraggingNode] = useState(false);
  const box = useMemo(() => {
    const b = bounds(saved);
    return { ...b, y: b.y * stretch, h: b.h * stretch };
  }, [saved, stretch]);

  const fit = (animate = true) => {
    if (!view.w || !view.h) return;
    const s = Math.max(MIN_SCALE, Math.min(1.1, (view.w - 48) / box.w, (view.h - 120) / box.h));
    // Scale is about the content's top-left (transformOrigin 0 0), so the offset puts the box's middle in the view's middle.
    const tx = view.w / 2 - (box.x + box.w / 2) * s;
    const ty = (view.h - 60) / 2 - (box.y + box.h / 2) * s;
    const set = (v: SharedValue<number>, to: number) => {
      v.value = animate ? withSpring(to, CANVAS_SPRING) : to;
    };
    set(scale, s);
    set(x, tx);
    set(y, ty);
  };
  const fitted = useRef(false);
  useEffect(() => {
    if (!view.w || fitted.current) return;
    fitted.current = true;
    fit(false);
  }, [view.w, view.h]);
  // Rotating changes the view's shape: fit again so nothing ends up off screen.
  const lastShape = useRef(direction);
  useEffect(() => {
    if (lastShape.current === direction) return;
    lastShape.current = direction;
    fit();
  }, [direction, view.w]);

  const zoomBy = (factor: number) => {
    haptic.select();
    const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale.value * factor));
    const cx = view.w / 2;
    const cy = view.h / 2;
    x.value = withSpring(cx - ((cx - x.value) / scale.value) * next, CANVAS_SPRING);
    y.value = withSpring(cy - ((cy - y.value) / scale.value) * next, CANVAS_SPRING);
    scale.value = withSpring(next, CANVAS_SPRING);
  };

  // One finger moves around; two belong to the pinch, which also follows the fingers' middle.
  // Leaves both navigation edge zones clear so interactive back and forward swipes work on the workflow designer.
  const pan = usePanGesture({
    maxPointers: 1,
    hitSlop: edgeSafeHitSlop(),
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onBegin: () => {
      "worklet";
      start.value = { x: x.value, y: y.value, scale: scale.value };
    },
    onUpdate: (e) => {
      "worklet";
      if (dragging.value) return;
      x.value = start.value.x + e.translationX;
      y.value = start.value.y + e.translationY;
    },
  });
  const pinch = usePinchGesture({
    onBegin: () => {
      "worklet";
      start.value = { x: x.value, y: y.value, scale: scale.value };
    },
    onUpdate: (e) => {
      "worklet";
      if (dragging.value) return;
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, start.value.scale * e.scale));
      // Keep the point under the fingers still while zooming.
      x.value = e.focalX - ((e.focalX - start.value.x) / start.value.scale) * next;
      y.value = e.focalY - ((e.focalY - start.value.y) / start.value.scale) * next;
      scale.value = next;
    },
    onDeactivate: () => {
      "worklet";
      start.value = { x: x.value, y: y.value, scale: scale.value };
    },
  });
  const moveAround = useSimultaneousGestures(pan, pinch);
  const content = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }] }));

  const kindColor = useKindColor();
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const width = box.x + box.w + PAD * 2;
  const height = box.y + box.h + PAD * 2;

  const edges = graph.edges.map((e) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return null;
    const across = b.position.x >= a.position.x + NODE_W * 0.75 || (b.position.x > a.position.x && Math.abs(b.position.y - a.position.y) < nodeHeight);
    const [sx, sy] = across ? [a.position.x + NODE_W, a.position.y + nodeHeight / 2] : [a.position.x + NODE_W / 2, a.position.y + nodeHeight];
    const [tx, ty] = across ? [b.position.x, b.position.y + nodeHeight / 2] : [b.position.x + NODE_W / 2, b.position.y];
    const bend = across ? Math.max(40, Math.abs(tx - sx) / 2) : Math.max(30, Math.abs(ty - sy) / 2);
    const d = across ? `M${sx},${sy} C${sx + bend},${sy} ${tx - bend},${ty} ${tx},${ty}` : `M${sx},${sy} C${sx},${sy + bend} ${tx},${ty - bend} ${tx},${ty}`;
    const branch = branchOf(e, a);
    const tone = branch === "no" || branch === "rejected" ? colors.danger : branch === "yes" || branch === "approved" ? colors.success : colors.lineStrong;
    return { id: e.id, d, tone, label: branch === "default" ? null : BRANCH_LABEL[branch], mx: (sx + tx) / 2, my: (sy + ty) / 2 - 6, tx, ty, across };
  });

  const handleDragStart = () => {
    haptic.select();
    setIsDraggingNode(true);
  };

  const handleDragDrop = (nodeId: string, baseX: number, baseY: number, dx: number, dy: number) => {
    setIsDraggingNode(false);
    if (Math.abs(dx) + Math.abs(dy) > 2) {
      onMove(nodeId, { x: baseX + dx, y: (baseY + dy) / stretch });
    }
  };

  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: colors.sunken }} onLayout={(e: LayoutChangeEvent) => setView({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}>
      <GestureDetector gesture={moveAround}>
        <View style={{ flex: 1 }} collapsable={false}>
          <Animated.View style={[{ position: "absolute", left: 0, top: 0, width, height, transformOrigin: "0 0" }, content]}>
            <Svg width={width} height={height} style={{ position: "absolute", left: 0, top: 0 }} pointerEvents="none">
              {edges.map(
                (e) =>
                  e && (
                    <Path key={e.id} d={e.d} stroke={e.tone} strokeWidth={2} fill="none" strokeLinecap="round" />
                  ),
              )}
              {edges.map(
                (e) =>
                  e?.label && (
                    <SvgText key={e.id + "l"} x={e.mx} y={e.my} fill={e.tone} fontSize={12} fontWeight="600" textAnchor="middle">
                      {e.label}
                    </SvgText>
                  ),
              )}
            </Svg>
            {graph.nodes.map((n) => (
              <CanvasNode
                key={n.id}
                node={n}
                nodeHeight={nodeHeight}
                color={kindColor(n.kind)}
                caption={summary(n, botName)}
                problems={(analysis[n.id]?.problems.length ?? 0) + (analysis[n.id] && !analysis[n.id].reachable ? 1 : 0)}
                editable={editable}
                scale={scale}
                dragging={dragging}
                dragId={dragId}
                dragOffset={dragOffset}
                onOpen={() => onOpen(n.id)}
                onDragStart={handleDragStart}
                onDrop={(dx, dy) => handleDragDrop(n.id, n.position.x, n.position.y, dx, dy)}
              />
            ))}
            {editable &&
              !isDraggingNode &&
              graph.nodes.flatMap((n) => {
                const ways = branchesOf(n.kind) ?? ["default" as Branch];
                return ways.map((b, i) => {
                  const taken = graph.edges.some((e) => e.from === n.id && branchOf(e, n) === b);
                  const offset = ways.length > 1 ? (i === 0 ? -0.22 : 0.22) : 0;
                  const px = direction === "across" ? n.position.x + NODE_W + 14 : n.position.x + NODE_W * (0.5 + offset) - 14;
                  const py = direction === "across" ? n.position.y + nodeHeight * (0.5 + offset) - 14 : n.position.y + nodeHeight + 10;
                  return (
                    <Tap
                      key={n.id + b}
                      onPress={() => onAdd(n.id, b)}
                      accessibilityRole="button"
                      accessibilityLabel={`Add a step after ${n.label}${b === "default" ? "" : ", " + BRANCH_LABEL[b]}`}
                      hitSlop={10}
                      style={{
                        position: "absolute",
                        left: px,
                        top: py,
                        width: 28,
                        height: 28,
                        borderRadius: 14,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: taken ? colors.surface : colors.accent,
                        borderWidth: taken ? 1 : 0,
                        borderColor: colors.lineStrong,
                      }}
                    >
                      <Plus size={16} color={taken ? colors.ink2 : colors.onAccent} strokeWidth={2.4} />
                    </Tap>
                  );
                });
              })}
          </Animated.View>
        </View>
      </GestureDetector>
      <Glass
        interactive
        style={{
          position: "absolute",
          right: space.md,
          bottom: space.md,
          flexDirection: "row",
          gap: space.xs,
          padding: space.xs,
          borderRadius: radius.pill,
        }}
      >
        <IconButton icon={Minus} label="Zoom out" size={40} onPress={() => zoomBy(1 / 1.25)} />
        <IconButton icon={Plus} label="Zoom in" size={40} onPress={() => zoomBy(1.25)} />
        <IconButton
          icon={LocateFixed}
          label="Fit the workflow"
          size={40}
          onPress={() => {
            haptic.select();
            fit();
          }}
        />
        {editable && (
          <IconButton
            icon={Rows3}
            label={direction === "across" ? "Tidy, left to right" : "Tidy, top to bottom"}
            size={40}
            onPress={() => {
              haptic.select();
              onTidy();
              fitted.current = false;
              setTimeout(() => fit(), 30);
            }}
          />
        )}
      </Glass>
    </View>
  );
}

function CanvasNode({
  node,
  nodeHeight,
  color,
  caption,
  problems,
  editable,
  scale,
  dragging,
  dragId,
  dragOffset,
  onOpen,
  onDragStart,
  onDrop,
}: {
  node: WorkflowNode;
  nodeHeight: number;
  color: string;
  caption: string;
  problems: number;
  editable: boolean;
  scale: SharedValue<number>;
  dragging: SharedValue<boolean>;
  dragId: SharedValue<string | null>;
  dragOffset: SharedValue<{ dx: number; dy: number }>;
  onOpen: () => void;
  onDragStart: () => void;
  onDrop: (dx: number, dy: number) => void;
}) {
  const { colors } = useTheme();
  const Icon = iconFor(node);
  const credBadge = credentialBadgeText(node);
  const quiet = node.kind === "agent" && node.config?.quiet === true;
  const nodeId = node.id;

  const hold = usePanGesture({
    enabled: editable,
    activateAfterLongPress: 280,
    onActivate: () => {
      "worklet";
      dragging.value = true;
      dragId.value = nodeId;
      dragOffset.value = { dx: 0, dy: 0 };
      scheduleOnRN(onDragStart);
    },
    onUpdate: (e) => {
      "worklet";
      const s = scale.value || 1;
      dragOffset.value = { dx: e.translationX / s, dy: e.translationY / s };
    },
    onDeactivate: () => {
      "worklet";
      const { dx, dy } = dragOffset.value;
      dragging.value = false;
      dragId.value = null;
      dragOffset.value = { dx: 0, dy: 0 };
      scheduleOnRN(onDrop, dx, dy);
    },
    onFinalize: () => {
      "worklet";
      if (dragId.value === nodeId) {
        dragging.value = false;
        dragId.value = null;
        dragOffset.value = { dx: 0, dy: 0 };
      }
    },
  });
  const tap = useTapGesture({ runOnJS: true, onActivate: () => onOpen() });
  const gesture = useCompetingGestures(hold, tap);

  const animatedNodeStyle = useAnimatedStyle(() => {
    const active = dragId.value === nodeId;
    return {
      transform: [
        { translateX: active ? dragOffset.value.dx : 0 },
        { translateY: active ? dragOffset.value.dy : 0 },
        { scale: withSpring(active ? 1.03 : 1, CANVAS_SPRING) },
      ],
      zIndex: active ? 20 : 1,
    };
  });

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        accessible
        accessibilityRole="button"
        accessibilityLabel={`${node.label}. ${caption}${problems ? `. ${problems} to fix` : ""}`}
        accessibilityHint={editable ? "Opens the step. Hold and drag to move it." : "Opens the step."}
        style={[
          {
            position: "absolute",
            left: node.position.x,
            top: node.position.y,
            width: NODE_W,
            height: nodeHeight,
            borderRadius: radius.md,
            backgroundColor: colors.surface,
            borderWidth: 1.5,
            borderColor: problems ? colors.warning : tint(color, 0.45),
            padding: space.sm,
            flexDirection: "row",
            gap: space.sm,
            alignItems: "center",
          },
          animatedNodeStyle,
        ]}
      >
        <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: tint(color, 0.18), alignItems: "center", justifyContent: "center" }}>
          <Icon size={18} color={color} strokeWidth={2.2} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <T variant="footnote" weight="700" numberOfLines={1} style={{ flexShrink: 1 }}>
              {node.label}
            </T>
            {quiet && <BellOff size={12} color={colors.muted} accessibilityLabel="Quiet" />}
          </View>
          {credBadge && (
            <View style={{ alignSelf: "flex-start", paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: colors.warningSoft }}>
              <T variant="caption" weight="700" numberOfLines={1}>
                {`🔑 ${credBadge}`}
              </T>
            </View>
          )}
          <T variant="caption" color="muted" numberOfLines={credBadge ? 1 : 2}>
            {caption}
          </T>
        </View>
        {problems > 0 && <TriangleAlert size={16} color={colors.warning} />}
      </Animated.View>
    </GestureDetector>
  );
}
