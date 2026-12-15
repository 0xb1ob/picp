/** A detached process group. The parent sends the command only after fsync of our group id. */
import { spawn } from "node:child_process";

if (!process.send) throw new Error("workspace supervisor requires IPC");
const abort = () => process.kill(-process.pid, "SIGKILL");
process.once("disconnect", abort);
process.once("message", (message: { program: string; args: string[] }) => {
	const child = spawn(message.program, message.args, { stdio: "ignore", shell: false });
	let error: string | undefined;
	child.on("error", (e: NodeJS.ErrnoException) => { error = `spawn failed (${e.code ?? "unknown"})`; });
	child.once("close", (code, signal) => {
		const failure = error ?? (signal ? `signal ${signal}` : code === 0 ? null : `exit ${code}`);
		process.send!({ failure }, () => {
			process.removeListener("disconnect", abort);
			if (process.connected) process.disconnect();
		});
	});
});
