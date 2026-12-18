import { parentPort, workerData } from "node:worker_threads";
import { deleteSession, forkSession, getSessionInfo } from "@anthropic-ai/claude-agent-sdk";

const { method, ref, options } = workerData;
const result = await ({ getSessionInfo, forkSession, deleteSession })[method](ref, options);
parentPort.postMessage(method === "getSessionInfo" ? !!result : result);
