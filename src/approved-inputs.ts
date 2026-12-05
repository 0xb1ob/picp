import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_ORIGINAL_TASK_MAX_BYTES as MAX } from "./contracts/reviews.ts";

export type ApprovedInput = { name: string; text: string };
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const safeName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(name) && name !== "manifest.json";

export function boundedText(path: string, check?: (fd: number) => void): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (check ? constants.O_NOFOLLOW : 0));
	try {
		check?.(fd);
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${path}: not a regular file`);
		if (stat.size > MAX) throw new Error(`${path}: complete planner input exceeds the byte cap; nothing truncated`);
		const bytes = Buffer.alloc(stat.size + 1);
		let n = 0;
		while (n < bytes.length) {
			const count = readSync(fd, bytes, n, bytes.length - n, null);
			if (!count) break;
			n += count;
		}
		const text = bytes.subarray(0, n).toString("utf8");
		if (n !== stat.size || !Buffer.from(text).equals(bytes.subarray(0, n))) throw new Error(`${path}: changed or not UTF-8`);
		return text;
	} finally { closeSync(fd); }
}

export function verifyGeneration(run: string, digest: string): ApprovedInput[] {
	if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`${run}: invalid approved-input digest`);
	const dir = generationDir(run, digest);
	const manifest = boundedText(join(dir, "manifest.json"));
	if (hash(manifest) !== digest) throw new Error(`${dir}/manifest.json: approved manifest digest mismatch`);
	let rows: { name: string; size: number; sha256: string }[];
	try { rows = JSON.parse(manifest); } catch { throw new Error(`${dir}/manifest.json: invalid JSON`); }
	return rows.map(({ name, size, sha256 }) => {
		if (!safeName(name)) throw new Error(`invalid approved input name ${name}`);
		const text = boundedText(join(dir, name));
		if (Buffer.byteLength(text) !== size || hash(text) !== sha256) throw new Error(`${name}: corrupt approved input`);
		return { name, text };
	});
}
export const generationDir = (run: string, digest: string) => join(run, "approved-inputs", digest);

export function publishGeneration(run: string, inputs: ApprovedInput[]): string {
	const names = new Set<string>();
	const manifest = JSON.stringify(inputs.map(({ name, text }) => {
		const size = Buffer.byteLength(text);
		if (!safeName(name) || names.has(name) || size > MAX) throw new Error(`${name}: invalid, duplicate or oversized approved input`);
		names.add(name);
		return { name, size, sha256: hash(text) };
	}));
	const digest = hash(manifest), dest = generationDir(run, digest);
	if (!existsSync(dest)) {
		const root = join(run, "approved-inputs");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		const tmp = mkdtempSync(join(root, ".stage-"));
		try {
			for (const file of inputs) writeFileSync(join(tmp, file.name), file.text, { mode: 0o400 });
			writeFileSync(join(tmp, "manifest.json"), manifest, { mode: 0o400 });
			try { renameSync(tmp, dest); } catch (error) { if (!existsSync(dest)) throw error; }
		} finally { rmSync(tmp, { recursive: true, force: true }); }
	}
	verifyGeneration(run, digest);
	return digest;
}

export const bindingFile = (run: string) => join(run, "approved-inputs", "dispatch.json");
export type Binding = { request: string; digest: string; initial?: string; gate?: { jobId: string; digest: string } };
export function binding(run: string): Binding | undefined {
	const path = bindingFile(run);
	if (!existsSync(path)) return undefined;
	try {
		const ref = JSON.parse(readFileSync(path, "utf8"));
		if (/^[a-f0-9]{64}$/.test(ref?.digest) && /^[a-f0-9]{64}$/.test(ref?.request)) return ref;
	} catch { /* A malformed binding is not permission to recapture. */ }
	throw new Error(`${path}: invalid approved input binding`);
}
export function bindGeneration(run: string, ref: Binding, replace = false): void {
	const file = bindingFile(run), tmp = `${file}.${randomUUID()}`;
	writeFileSync(tmp, JSON.stringify(ref), { flag: "wx", mode: 0o600 });
	try {
		if (replace) renameSync(tmp, file);
		else linkSync(tmp, file);
	} finally { rmSync(tmp, { force: true }); }
}
export const requestKey = (task?: string, path?: string, attachments?: string[]) => hash(JSON.stringify([task, path, attachments ?? []]));
