// A picture generation as a row of the open chat's list ("image-gen-v1"): plain, no React Native
// (tests/image-gen-row.test.ts). The row holds only flat values and a list of flat pictures, so
// `reuseItems` (turn.ts) keeps it as the same object while nothing it shows changed, and a turn's
// next step never draws it again. Its key is the generation's id, the same while it is made, when
// its picture arrives and when it fails: the list never remounts it or moves.
import type { Run } from "@/link/types";
import type { ImageGen, ImageGenImage } from "./imageGen";

export type ImageItem = {
  kind: "image";
  key: string;
  chatId: string;
  runId: string;
  /** Its turn is still under way: a "working" generation is really being made. */
  runWorking: boolean;
  runEnding?: string;
  at: number;
  id: string;
  prompt: string;
  status: ImageGen["status"];
  width: number;
  height: number;
  count: number;
  progress?: string;
  percent?: number;
  images?: ImageGenImage[];
  failureKind?: string;
  failureDetail?: string;
  again?: boolean;
};

/** The row for one generation of `run`. */
export function imageItem(run: Pick<Run, "id" | "chatId" | "status" | "ending">, job: ImageGen): ImageItem {
  return {
    kind: "image",
    key: "img:" + job.id,
    chatId: run.chatId,
    runId: run.id,
    runWorking: run.status === "Working",
    ...(run.ending && { runEnding: run.ending }),
    at: job.at,
    id: job.id,
    prompt: job.prompt,
    status: job.status,
    width: job.width,
    height: job.height,
    count: job.count,
    ...(job.progress && { progress: job.progress }),
    ...(typeof job.percent === "number" && { percent: job.percent }),
    ...(job.images?.length && { images: job.images.map((image) => ({ ...image })) }),
    ...(job.failure && { failureKind: String(job.failure.kind), ...(job.failure.detail && { failureDetail: job.failure.detail }) }),
    ...(job.again && { again: true }),
  };
}

/** The generation a row stands for, as the shared rules read it (imageGenView). */
export function jobOf(item: ImageItem): ImageGen {
  return {
    id: item.id,
    at: item.at,
    prompt: item.prompt,
    status: item.status,
    width: item.width,
    height: item.height,
    count: item.count,
    ...(item.progress && { progress: item.progress }),
    ...(item.percent !== undefined && { percent: item.percent }),
    ...(item.images && { images: item.images }),
    ...(item.failureKind && { failure: { kind: item.failureKind, ...(item.failureDetail && { detail: item.failureDetail }) } }),
    ...(item.again && { again: true }),
  };
}

/** A turn's generations as rows with the time each sits at, for chatTimeline. */
export const imageRows = (run: Run): ImageItem[] => (run.images ?? []).filter((job) => job && typeof job.id === "string").map((job) => imageItem(run, job));
