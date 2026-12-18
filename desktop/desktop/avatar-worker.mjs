import { parentPort, workerData } from "node:worker_threads";
import { AvatarDrawingError, compileAvatarDrawing } from "./avatar-drawing.mjs";

try {
  const { drawing, checkQuality } = workerData;
  parentPort.postMessage({ face: await compileAvatarDrawing(drawing, { checkQuality }) });
} catch (error) {
  if (!(error instanceof AvatarDrawingError)) throw error;
  parentPort.postMessage({ problem: error.message });
}
