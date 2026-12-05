import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "./json-store.ts";

export interface RepairBinding {
	repo: string;
	number: number;
	url: string;
	head: string;
	base: string;
	headSha: string;
	pushed?: string;
}

const file = (runDir: string) => join(runDir, "repair-binding.json");
export function saveRepairBinding(runDir: string, binding: RepairBinding | null): void {
	atomicWriteJson(file(runDir), binding);
}

export function repairBinding(runDir: string, required = false): RepairBinding | undefined {
	try {
		const binding = JSON.parse(readFileSync(file(runDir), "utf8"));
		if (binding === null) return undefined;
		if (!/^[\w.-]+\/[\w.-]+$/.test(binding.repo) || !Number.isSafeInteger(binding.number) || binding.number < 1 ||
			typeof binding.url !== "string" || binding.url.toLowerCase() !== `https://github.com/${binding.repo}/pull/${binding.number}`.toLowerCase() ||
			typeof binding.head !== "string" || !binding.head || typeof binding.base !== "string" || !binding.base ||
			!/^[0-9a-f]{40}$/.test(binding.headSha) || (binding.pushed !== undefined && !/^[0-9a-f]{40}$/.test(binding.pushed))) {
			throw new Error("Invalid repair binding; hand off to the operator");
		}
		return binding;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			if (required) throw new Error("Dispatch binding missing; hand off to the operator");
			return undefined;
		}
		throw e;
	}
}
