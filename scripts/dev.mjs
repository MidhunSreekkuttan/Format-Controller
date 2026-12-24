import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";

const root = process.cwd();
const pythonBin = join(root, "backend", "env", process.platform === "win32" ? "Scripts" : "bin");
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
const env = {
  ...process.env,
  [pathKey]: `${pythonBin}${delimiter}${process.env[pathKey] ?? ""}`,
};

const cli = spawn(process.execPath, [join(root, "node_modules", "vercel", "dist", "vc.js"), "dev", "--local", "--global-config", join(root, ".vercel-local")], {
  cwd: root,
  env,
  stdio: "inherit",
});

cli.on("error", (error) => {
  console.error(`Could not start Vercel's local services: ${error.message}`);
  process.exitCode = 1;
});
cli.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => cli.kill(signal));
}
