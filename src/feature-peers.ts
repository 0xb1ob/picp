import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import type { CommandPost } from "./command-post.ts";
import { isoTimestamp, IsoTimestampSchema, JobIdSchema, LAYOUT, type RunEvent, validate } from "./contracts.ts";
import { checkMember, memberScope } from "./feature-admission.ts";
import { featureForJob, type FeatureManifest, type FeatureMember } from "./feature-plan.ts";
import { hasEnvelopeOnDisk } from "./fleet.ts";
import { atomicWriteJson } from "./json-store.ts";
import { ledgerJobsView } from "./ledger.ts";
import { liveUsageJobs } from "./mandate-usage.ts";
import { capReached, isActive } from "./mandate.ts";
import { advisory, PEER_TOOLS, PeerMessageSchema, type PeerMessage, type PeerReply, type PeerRequest } from "./peer-tools.ts";
import { redactSecrets } from "./redact-secrets.ts";
import { SECRET_PATTERNS } from "./secret-patterns.ts";
import type { SpawnRequest } from "./worker-manager.ts";
import type { WorkerProcess, WorkerSpawnOptions } from "./worker-process.ts";

const limit = 128;
const rowSchema = Type.Object({
	...PeerMessageSchema.properties,
	sender: JobIdSchema,
	generation: Type.Integer({ minimum: 1 }),
	message_id: Type.String({ pattern: "^pm-[0-9a-f-]{36}$" }),
	created_at: IsoTimestampSchema,
	offered_at: Type.Optional(IsoTimestampSchema),
	answered_by: Type.Optional(Type.String({ pattern: "^[pw]m-[0-9a-f-]{36}$" })),
	cancelled_at: Type.Optional(IsoTimestampSchema),
}, { additionalProperties: false });
type Row = Static<typeof rowSchema>;
const history = Type.Array(rowSchema, { maxItems: limit });
const safe = (value: string) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && redactSecrets(value) === value &&
	!SECRET_PATTERNS.some(({ re }) => re.test(value));
const compact = (text: string) => safe(text.replace(/\s+/g, " ")) ? text.replace(/\s+/g, " ").slice(0, 180) : "[withheld]";
const open = (row: Row) => row.type === "question" && !row.answered_by && !row.cancelled_at;
const status = (row: Row) => row.cancelled_at ? "cancelled" : row.answered_by ? "answered" :
	row.to === "parent" ? "filed" : row.offered_at ? "offered" : "parked";
const view = (row: Row) => ({
	message_id: row.message_id, sender: row.sender, to: row.to, type: row.type, message: row.message,
	correlation_id: row.correlation_id, state: status(row),
});
const refused = (text: string): PeerReply => ({ success: false, text: `Peer request refused. ${text}` });

function read(file: string): Row[] {
	if (!existsSync(file)) return [];
	const parsed = validate<Row[]>(history, JSON.parse(readFileSync(file, "utf8")));
	if (!parsed.ok || parsed.value.some(r => !safe(r.message))) throw new Error("Invalid peer history");
	return parsed.value;
}

type Participant = { worker: WorkerProcess; generation: number };
type Ports = Pick<CommandPost, "home" | "manager" | "fleet" | "runs" | "mandates">;

function historyFor({ home, runs }: Ports, group: FeatureManifest) {
	const file = join(home, LAYOUT.state, "feature-messages", `${group.digest}.json`);
	const rows = read(file);
	const member = (id: string) => group.members.some(m => m.job_id === id);
	if (rows.some(r => !member(r.sender) || (r.to !== "parent" && !member(r.to)))) throw new Error("Invalid peer membership");
	const changed = new Set<Row>();
	const save = () => {
		if (!changed.size) return;
		if (!validate(history, rows).ok) throw new Error("Invalid peer update");
		atomicWriteJson(file, rows, { mode: 0o600, syncDir: true });
		for (const row of changed) {
			for (const id of [row.sender, row.to]) {
				if (id === "parent") continue;
				runs.open(id).cp("peer_message", { ...view(row), unanswered: open(row), answered_by: row.answered_by });
			}
		}
		changed.clear();
	};
	return { rows, changed, save };
}

/** Only the owning parent can associate a live child channel with a feature job. */
export class FeaturePeers {
	readonly #ports: Ports;
	readonly #owns: () => boolean;

	constructor(ports: Ports, owns: () => boolean) {
		this.#ports = ports;
		this.#owns = owns;
	}

	tools(request: SpawnRequest) {
		const { identity, profile, key } = request;
		return (!key || key === identity.jobId) && identity.kind === "ship" && profile.frontmatter.role === "implementer"
			&& featureForJob(this.#ports.home, identity.jobId) ? PEER_TOOLS : [];
	}

	#observe(group: FeatureManifest, event: RunEvent) {
		const payload = event.payload as Record<string, unknown>;
		const reply = event.type === "worker_message" && payload.state === "recorded" && typeof payload.correlation_id === "string";
		const finish = ["worker_revived", "shutdown_requested", "failure", "process_exit", "envelope_received"].includes(event.type);
		if ((!reply && !finish) || !this.#owns()) return;
		try {
			const { rows, changed, save } = historyFor(this.#ports, group);
			for (const row of rows) {
				if (reply && open(row) && row.to === "parent" && row.sender === event.job_id && row.message_id === payload.correlation_id) {
					row.answered_by = String(payload.message_id);
					changed.add(row);
				}
				if (finish && !row.cancelled_at && ((row.to === event.job_id && !row.offered_at) ||
					(open(row) && (row.sender === event.job_id || row.to === event.job_id)))) {
					row.cancelled_at = isoTimestamp();
					changed.add(row);
				}
			}
			save();
		} catch (err) {
			console.warn("[cp] peer reconciliation failed:", err instanceof Error ? err.message : "unknown error");
		}
	}

	bind(id: string): NonNullable<WorkerSpawnOptions["onPeer"]> {
		const bound = featureForJob(this.#ports.home, id)?.manifest;
		if (!bound) throw new Error("Missing feature at spawn");
		this.#ports.runs.open(id).observePeer = event => this.#observe(bound, event);
		const seen = new Map<string, number>();
		return (source, request) => {
			try {
				const { home, manager } = this.#ports;
				const group = featureForJob(home, id)?.manifest;
				if (!group || group.digest !== bound.digest || manager.closing || !this.#owns() || manager.get(id)?.worker !== source) {
					return refused("Stale worker or feature.");
				}
				const active = participants(this.#ports, group);
				if (!active) return refused("Feature authority inactive or capped.");
				const self = active.roster.get(id);
				if (!self || self.worker !== source) return refused("Worker is no longer active.");
				return exchange(this.#ports, group, active, id, self, request, seen);
			} catch (err) {
				console.warn("[cp] peer routing failed:", err instanceof Error ? err.message : "unknown error");
				return refused("Unable to verify membership, authority or history. Retry with the same retry_id only.");
			}
		};
	}
}

function participants({ home, manager, fleet, mandates, runs }: Ports, group: FeatureManifest) {
	const grant = mandates.require(group.mandate_id);
	const jobs = fleet.read().jobs;
	const ledger = ledgerJobsView(home);
	if (!isActive(grant, mandates.authorityNow()) || grant.coverage_superseded ||
		capReached(grant, mandates.withReviewerSpend(liveUsageJobs(fleet, runs), [grant]))) return;
	const roster = new Map<string, Participant>();
	const live = (member: FeatureMember) => {
		const jobId = member.job_id;
		const job = jobs.find(j => j.job_id === jobId);
		const worker = manager.get(jobId)?.worker;
		if (!ledger.some(item => item.id === jobId && item.status !== "closed")) return;
		if (job?.phase !== "waiting" || job.reported_at || job.project !== member.project || job.kind !== "ship" ||
			job.worker?.role !== "implementer" || job.worker.exited_at || manager.stopping(jobId) || !worker?.alive ||
			job.worker.pid !== worker.pid || hasEnvelopeOnDisk(home, jobId) || (grant.job_ids?.length && !grant.job_ids.includes(jobId))) return;
		checkMember(mandates, grant, member, memberScope(group, member));
		const generation = runs.open(jobId).generation;
		if (generation) roster.set(jobId, { worker, generation });
	};
	for (const member of group.members) live(member);
	return { roster, jobs };
}

function exchange(ports: Ports, group: FeatureManifest, active: NonNullable<ReturnType<typeof participants>>,
	id: string, self: Participant, request: PeerRequest, seen: Map<string, number>): PeerReply {
	const { roster, jobs } = active;
	const { rows, changed, save } = historyFor(ports, group);
	for (const row of rows) {
		const staleRecipient = row.to !== "parent" && roster.get(row.to)?.generation !== row.to_generation;
		const staleQuestion = open(row) && roster.get(row.sender)?.generation !== row.generation;
		if (!row.cancelled_at && (staleQuestion || (staleRecipient && (!row.offered_at || open(row))))) {
			row.cancelled_at = isoTimestamp();
			changed.add(row);
		}
	}
	save();
	let receipt;
	if (request.name === "cp_message") {
		const checked = validate<PeerMessage>(PeerMessageSchema, request.input);
		if (!checked.ok) return refused("Use only to, type, message, correlation_id, retry_id and to_generation.");
		const result = submit(id, self.generation, checked.value, rows, roster, seen);
		if ("success" in result) return result;
		receipt = { message_id: result.row.message_id, state: status(result.row), repeated: result.repeat };
		if (!result.repeat) {
			changed.add(result.row);
			if (result.question) changed.add(result.question);
			save();
			roster.get(result.row.to)?.worker.peerAvailable();
		}
	} else if (!["cp_peers", "inbox"].includes(request.name) || JSON.stringify(request.input) !== "{}") {
		return refused("Unknown peer request or unexpected arguments.");
	}
	const pending = rows.filter(r => r.to === id && !r.offered_at && !r.cancelled_at);
	if (request.name === "inbox" && !pending.length) return { success: true, text: "" };
	const offered = pending.slice(0, 5);
	for (const row of offered) {
		row.offered_at = isoTimestamp();
		changed.add(row);
	}
	save();
	if (pending.length > offered.length) self.worker.peerAvailable();
	const peers = request.name === "cp_peers" ? group.members.filter(m => m.job_id !== id).map(m => {
		const other = roster.get(m.job_id);
		if (other) seen.set(m.job_id, other.generation);
		else seen.delete(m.job_id);
		return {
			job_id: m.job_id, project: m.project, responsibility: compact(m.responsibility),
			status: other ? (other.worker.busy ? "working" : "idle") : jobs.find(j => j.job_id === m.job_id)?.phase ?? "planned",
			interfaces: [...(m.inputs ?? []).map(i => i.output), ...(m.outputs ?? []).map(o => o.name), ...group.interfaces].slice(0, 3).map(compact),
			can_message: !!other, generation: other?.generation,
		};
	}) : undefined;
	const decisions = peers ? rows.filter(r => r.type === "answer" && r.offered_at && !r.cancelled_at).slice(-3)
		.map(r => ({ ...view(r), question: compact(rows.find(q => q.message_id === r.correlation_id)?.message ?? ""), message: compact(r.message) })) : undefined;
	const unanswered = peers ? rows.filter(r => (r.sender === id || r.to === id) && open(r)).slice(-6).map(view) : undefined;
	return { success: true, text: JSON.stringify({ advisory, receipt, peers, decisions, unanswered, inbox: offered.map(view) }) };
}

function submit(sender: string, generation: number, input: PeerMessage, rows: Row[], roster: Map<string, Participant>,
	seen: Map<string, number>): PeerReply | { row: Row; repeat: boolean; question?: Row } {
	const { type, to, retry_id, correlation_id, message } = input;
	if (!message.trim() || !safe(message) || (retry_id && !safe(retry_id))) return refused("Keep advice to one line without secrets.");
	if (to === sender) return refused("Cannot message yourself.");
	const target = roster.get(to);
	const prior = retry_id && rows.find(r => r.sender === sender && r.retry_id === retry_id);
	if (prior) {
		if (prior.generation !== generation || prior.to !== to || prior.message !== message || prior.type !== type ||
			prior.correlation_id !== correlation_id || (input.to_generation && prior.to_generation !== input.to_generation)) {
			return refused("Retry ID already in use.");
		}
		return { row: prior, repeat: true };
	}
	if (to !== "parent" && (!target || seen.get(to) !== target.generation ||
		(input.to_generation && input.to_generation !== target.generation))) return refused("Unavailable or stale peer. Refresh cp_peers.");
	if (to === "parent" && input.to_generation) return refused("Parent has no worker generation.");
	const pair = rows.filter(r => (r.sender === sender && r.to === to) || (r.sender === to && r.to === sender));
	const question = pair.find(r => open(r) && r.message_id === correlation_id && r.sender === to && r.offered_at &&
		r.to_generation === generation && r.generation === target?.generation);
	if (type === "answer" ? !question : !!correlation_id) return refused("Only answer an offered open question with its correlation_id.");
	if (type === "question" && pair.some(open)) return refused("An unanswered question already exists for this pair.");
	if (pair.some(r => r.message.trim().toLowerCase() === message.trim().toLowerCase())) return refused("Repeated advice loop.");
	if (rows.length >= limit || pair.length >= 8 || (type !== "answer" && pair.length >= 7)) return refused("Feature advisory limit reached.");
	const row: Row = {
		...input, sender, generation, to_generation: target?.generation, message_id: `pm-${randomUUID()}`, created_at: isoTimestamp(),
	};
	if (question) question.answered_by = row.message_id;
	rows.push(row);
	return { row, repeat: false, question };
}
