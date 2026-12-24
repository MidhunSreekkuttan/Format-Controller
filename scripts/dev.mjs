import { spawn } from "node:child_process";
import { join } from "node:path";

const root = process.cwd();
const python = join(root, "backend", "env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const api = spawn(python, ["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8001"], {
  cwd: join(root, "backend"),
  stdio: "inherit",
});
const children = [api];
let stopping = false;

function stopAll() {
  stopping = true;
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, stopAll);
}

async function waitForApi() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (api.exitCode !== null) throw new Error("FastAPI exited before it became ready.");
    try {
      const response = await fetch("http://127.0.0.1:8001/health", { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error("FastAPI did not become ready on port 8001.");
}

try {
  await waitForApi();
  if (!stopping) {
    const frontend = spawn(process.execPath, [join(root, "node_modules", "next", "dist", "bin", "next"), "dev", "--hostname", "127.0.0.1", "--port", "3000"], {
      cwd: root,
      stdio: "inherit",
    });
    children.push(frontend);
    frontend.on("exit", (code) => {
      if (!stopping) {
        process.exitCode = code ?? 0;
        stopAll();
      }
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the converter services.");
  process.exitCode = 1;
  stopAll();
}

api.on("error", (error) => {
  console.error(`Could not start FastAPI with ${python}: ${error.message}`);
  process.exitCode = 1;
  stopAll();
});
api.on("exit", (code) => {
  if (!stopping) {
    process.exitCode = code ?? 1;
    stopAll();
  }
});
