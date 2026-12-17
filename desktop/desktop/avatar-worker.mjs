import { parentPort, workerData } from "node:worker_threads";
import { AvatarDrawingError, compileAvatarDrawing } from "./avatar-drawing.mjs";

try {
  parentPort.postMessage({ face: await compileAvatarDrawing(workerData) });
} catch (error) {
  if (!(error instanceof AvatarDrawingError)) throw error;
  parentPort.postMessage({ problem: error.message });
}
