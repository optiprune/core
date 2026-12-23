import { AnalyzerPlugin } from "../types.js";
import { t } from "../ast-utils.js";
import path from "pathe";

const WORKER_FILE_PATTERN = /\.(worker|sw)\.[cm]?[jt]sx?$/i;

function extractWorkerPath(arg: any): string | undefined {
  if (t.isStringLiteral(arg)) return arg.value;
  if (
    arg?.type === "NewExpression" &&
    t.isIdentifier(arg.callee) &&
    arg.callee.name === "URL" &&
    t.isStringLiteral(arg.arguments?.[0])
  ) {
    return arg.arguments[0].value;
  }
  return undefined;
}

export const WorkerPlugin: AnalyzerPlugin = {
  name: "worker-plugin",
  version: "1.1.0",

  lifecycle: {
    onFileStart: (fileId, adapter) => {
      const normalized = fileId.replace(/\\/g, "/");

      // Protect Web Worker and Service Worker files matching standard naming conventions
      if (WORKER_FILE_PATTERN.test(normalized)) {
        adapter.markAsUsed(fileId);
      }
    },

    onASTNode: (node: any, fileId, adapter) => {
      // 1. Detect 'new Worker("./worker.js")', 'new SharedWorker(...)', or
      //    'new Worker(new URL("./worker.ts", import.meta.url))'
      if (t.isNewExpression(node) && t.isIdentifier(node.callee)) {
        if (node.callee.name === "Worker" || node.callee.name === "SharedWorker") {
          adapter.markAsUsed(fileId);

          const relativeWorkerPath = extractWorkerPath(node.arguments[0]);
          if (relativeWorkerPath) {
            adapter.markRelativeFileAsUsed(fileId, relativeWorkerPath);
          }
        }
      }

      // 2. Detect 'navigator.serviceWorker.register("./sw.js")'
      if (
        t.isCallExpression(node) &&
        t.isMemberExpression(node.callee) &&
        t.isIdentifier(node.callee.property) &&
        node.callee.property.name === "register"
      ) {
        const obj = node.callee.object;
        if (
          t.isMemberExpression(obj) &&
          t.isIdentifier(obj.object) &&
          obj.object.name === "navigator" &&
          t.isIdentifier(obj.property) &&
          obj.property.name === "serviceWorker"
        ) {
          adapter.markAsUsed(fileId);

          const relativeSwPath = extractWorkerPath(node.arguments[0]);
          if (relativeSwPath) {
            adapter.markRelativeFileAsUsed(fileId, relativeSwPath);
          }
        }
      }
    },
  },
};

export default WorkerPlugin;
