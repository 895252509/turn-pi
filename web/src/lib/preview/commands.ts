/**
 * preview_command 的进程内分发：store 的 EventSource 收到事件后调用 emitPreviewCommand，
 * bridge-client 等消费方通过 onPreviewCommand 订阅。单独成模块是为了避免
 * store ⇄ bridge-client 循环依赖。
 */

export interface PreviewCommandFrame {
	requestId?: string;
	previewId?: string;
	command?: string;
	payload?: unknown;
}

type Listener = (frame: PreviewCommandFrame) => void;

const listeners = new Set<Listener>();

export function onPreviewCommand(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function emitPreviewCommand(frame: PreviewCommandFrame): void {
	for (const listener of listeners) listener(frame);
}
