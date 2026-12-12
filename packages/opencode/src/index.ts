import { foremanPlugin, type Answer } from "./plugin.ts";

/** Runs `foreman` from the worker's PATH, in the launch's environment, which names the role. */
const foreman = async (args: ReadonlyArray<string>): Promise<Answer> => {
  const child = Bun.spawn(["foreman", ...args], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return code === 0 ? { ok: true } : { ok: false, detail: stderr.trim() || `exit ${code}` };
};

export default foremanPlugin(process.env, process.cwd(), foreman, (line) => console.error(line));
