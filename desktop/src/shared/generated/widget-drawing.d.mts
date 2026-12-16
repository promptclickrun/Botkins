import type { DrawingColor, DrawingFace, DrawingPaint, HomeWidget, WidgetDrawing } from "../homeWidgets.ts";
export type DrawingMode = "light" | "dark" | "tinted";
export const drawingLimits: { layers: number; imageBytes: number; imagePixels: number; coord: number; pathSegments: number };
export const drawingFamilies: HomeWidget["size"][];
export function checkFace(face: unknown, path?: string): DrawingFace;
export function readDrawing(drawing: unknown): WidgetDrawing | undefined;
export function drawingFace(drawing: WidgetDrawing | undefined, family: HomeWidget["size"]): DrawingFace | undefined;
export function modeColor(color: DrawingColor, mode?: DrawingMode): string;
export function paintColor(paint: DrawingPaint, mode?: DrawingMode): string;
export function drawingWords(face: DrawingFace | undefined): string[];
export function drawingSvg(face: DrawingFace, mode?: DrawingMode,
  options?: { width?: number; height?: number; idPrefix?: string; platform?: "ios" | "android" | "web"; fluid?: boolean; transparent?: boolean }): string;
