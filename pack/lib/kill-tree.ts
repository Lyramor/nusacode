import { spawnSync, type ChildProcess } from "node:child_process";

/**
 * Stops a process and everything it started. On Windows a killed process gets no chance to stop the
 * command it was running, which would carry on by itself. This waits for that to finish, because Node
 * takes its direct children with it when it exits, and their commands can't be found without them.
 */
export function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined && child.exitCode === null) {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
  }
  child.kill();
}
