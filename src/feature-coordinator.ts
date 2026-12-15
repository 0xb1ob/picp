import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandPost } from "./command-post.ts";
import { isoTimestamp, paths, type FleetRecord } from "./contracts.ts";
import { MandateError } from "./mandate-accounting.ts";
import { isPidAlive } from "./fleet.ts";
import { featureForJob } from "./feature-plan.ts";
import { combineFeature, readSlice, slicePath } from "./feature-integration.ts";
import { bindFeatureDispatch, verifyFeatureAdmission } from "./feature-dispatch.ts";
import { type JobClaims, withJobClaim } from "./job-claims.ts";
import { boundedWakeupId, type DurableWakeupInput } from "./wakeup-outbox.ts";
import { assertDispatchOpen } from "./drain.ts";

export class FeatureCoordinator {
	readonly #post: CommandPost;
	readonly #claims: JobClaims;
	readonly #owns: () => boolean;
	#recovering = false;
	readonly #notify: (wake: DurableWakeupInput) => void;
	#driving?: Promise<void>;
	#again = false;

	constructor(post: CommandPost, claims: JobClaims, notify: (wake: DurableWakeupInput) => void, owns: () => boolean) {
		this.#owns = owns;
		this.#post = post;
		this.#claims = claims;
		this.#notify = notify;
	}

	#notice(id: string, state: "wait" | "resume" | "blocked", message: string) {
		this.#post.runs.open(id).cp(`feature_${state}`, { message });
		this.#notify({ id: boundedWakeupId(`feature:${id}:${state}:${message}`), job_id: id, keys: [id],
			kind: "recovery", content: `${id} feature ${state} — ${message}` });
	}

	/** A settled lead has parked its slice. Keep the session and lease, release only the process. */
	async finish(id: string): Promise<boolean> {
		const { home, manager, fleet } = this.#post;
		if (!this.#owns() || !existsSync(slicePath(home, id))) return false;
		const current = fleet.require(id);
		if (!readSlice(home, current) || current.phase !== "waiting" || current.reported_at) return false;
		await withJobClaim(this.#claims, id, "park", async () => {
			const worker = manager.get(id);
			if (!worker && !current.worker.exited_at && isPidAlive(current.worker.pid)) throw new Error("unowned owner process is still alive");
			await fleet.mutate(jobs => {
				const job = jobs.find(j => j.job_id === id);
				if (!job || job.phase !== "waiting" || job.reported_at || job.worker.pid !== current.worker.pid || !readSlice(home, job)) {
					throw new Error("feature state changed before park");
				}
				job.phase = "awaiting_contributions";
			});
			if (worker) {
				await manager.shutdown(id);
				if (worker.worker.alive) throw new Error("lead shutdown did not complete");
				await fleet.patch(id, { worker: { ...current.worker, exited_at: isoTimestamp() } });
			}
			this.#notice(id, "wait", "Lead checkpoint saved. Finish the remaining contributors on their own leases.");
		}, async owner => { throw new Error(`${id} is busy with ${owner}`); }).catch(error => this.#notice(id, "blocked", String(error)));
		this.wake();
		return true;
	}

	/** Slot callbacks can arrive during reconciliation. Only a successful recovery may resume work. */
	async reconcile<T>(steps: () => Promise<T>): Promise<T> {
		this.#recovering = true;
		const result = await steps();
		this.#recovering = false;
		this.wake();
		return result;
	}

	/** Restore a checkpoint that reached disk between the last tool invocation and a parent exit. */
	async recover() {
		if (!this.#owns()) return;
		const { fleet, home } = this.#post;
		for (const job of fleet.list({ phase: "waiting" })) {
			if (!existsSync(slicePath(home, job.job_id)) || existsSync(join(home, paths.envelopeFile(job.job_id)))) continue;
			try { await this.finish(job.job_id); }
			catch (error) { this.#notice(job.job_id, "blocked", String(error)); }
		}
	}

	wake() {
		if (this.#recovering || this.#post.manager.closing || !this.#owns()) return;
		if (this.#driving) { this.#again = true; return; }
		this.#driving = Promise.resolve().then(async () => {
			do {
				this.#again = false;
				for (const record of this.#post.fleet.list({ phase: "awaiting_contributions" })) {
					if (this.#recovering || this.#post.manager.closing || !this.#owns()) return;
					try {
						await withJobClaim(this.#claims, record.job_id, "resume", () => this.#resume(record), async () => undefined);
					} catch (error) {
						if (error instanceof MandateError && error.code === "parallelism_full") continue;
						this.#notice(record.job_id, "blocked", (error as Error).message);
					}
				}
			} while (this.#again);
		}).catch(error => console.error("feature recovery:", error)).finally(() => { this.#driving = undefined; });
	}

	async #resume(job: FleetRecord) {
		const post = this.#post;
		const { home, fleet, manager, mandates } = post;
		const id = job.job_id;
		const binding = featureForJob(home, id);
		if (!binding || binding.manifest.owner_id !== id) throw new Error("missing feature owner");
		const { manifest } = binding;
		const checkpoint = readSlice(home, job);
		if (!checkpoint) throw new Error("missing suspended feature checkpoint");
		if (manager.get(id)?.worker.alive || (!job.worker.exited_at && isPidAlive(job.worker.pid))) throw new Error("lead process still alive");
		let pending = false;
		for (const m of manifest.members) {
			if (m.role !== "contributor") continue;
			const record = fleet.get(m.job_id);
			if (record?.phase === "failed") throw new Error(`${m.job_id} failed, continue that contributor on its own lease`);
			if (record?.phase !== "done") {
				if ((await post.ledger().show(m.job_id)).status === "closed") throw new Error(`${m.job_id} closed without verified work`);
				pending = true;
			}
		}
		if (pending || !post.heldRelease.capacityFree()) return;
		const issue = await post.ledger().show(id);
		if (issue.status === "closed" || issue.status === "deferred") throw new Error("feature owner is no longer active");
		const admit = async () => {
			if (this.#recovering || !this.#owns() || manager.closing) throw new Error("no active parent to resume lead");
			assertDispatchOpen(home, "dispatch");
			const permission = await mandates.assertDispatchAllowed({ jobId: id, project: job.project, kind: "ship",
				risk: job.routing?.risk ?? manifest.risk, pathHints: binding.member.paths }, fleet.read().jobs);
			bindFeatureDispatch(home, { jobId: id });
			verifyFeatureAdmission(home, issue, mandates, permission.selected?.id, fleet);
			if (fleet.require(id).phase !== "awaiting_contributions") throw new Error("feature owner changed before resumption");
		};
		await admit();
		const result = await combineFeature(home, fleet, job, manifest, checkpoint);
		await admit();
		const revived = await post.revive(id, { featureResume: result });
		if (!revived.nativeResumed) {
			const answer = await post.send({ jobId: id, message: result.note, mode: "prompt" });
			if (answer.receipt !== "delivered") throw new Error(`Lead resumed idle, cp_send the integration result: ${result.note}`);
		}
		this.#notice(id, "resume", result.note);
	}
}
