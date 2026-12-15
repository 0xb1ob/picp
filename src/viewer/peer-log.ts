/** Tool arguments precede admission. Only the parent's peer_message event establishes submitted advice. */
export function isPeerTool(name: unknown) {
	return name === "cp_message" || name === "cp_peers" || name === "mcp__picp__cp_message" || name === "mcp__picp__cp_peers";
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
const peerBlock = (block: unknown) => fields(block) && block.type === "toolCall" && isPeerTool(block.name);
const refusal = "Peer request refused. Input withheld.";

/** Pi repeats tool arguments in assistant messages and may echo invalid arguments in validation errors. */
export function peerLogMessage(message: Fields): Fields {
	if (message.role === "toolResult" && message.isError && isPeerTool(message.toolName)) {
		return { ...message, content: [{ type: "text", text: refusal }], details: {} };
	}
	if (!Array.isArray(message.content) || !message.content.some(peerBlock)) return message;
	const content = message.content.map(block => peerBlock(block)
		? { type: "toolCall", id: block.id, name: block.name, arguments: {} } : block);
	return { ...message, content };
}

export function peerLogEvent(event: Fields): Fields {
	if (isPeerTool(event.toolName)) {
		const { args: _args, partialResult: _partial, ...safe } = event;
		if (event.isError) safe.result = { content: [{ type: "text", text: refusal }] };
		return safe;
	}
	const logged = { ...event };
	if (fields(event.message)) logged.message = peerLogMessage(event.message);
	for (const key of ["messages", "toolResults"]) {
		const values = event[key];
		if (Array.isArray(values)) logged[key] = values.map(item => fields(item) ? peerLogMessage(item) : item);
	}
	const delta = event.assistantMessageEvent;
	if (fields(delta) && (peerBlock(delta.toolCall) || [delta.partial, delta.message, delta.error]
		.some(item => fields(item) && Array.isArray(item.content) && item.content.some(peerBlock)))) {
		logged.assistantMessageEvent = { type: delta.type };
	}
	return logged;
}
