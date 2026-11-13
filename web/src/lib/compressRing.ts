/**
 * 压缩按钮的「提醒百分比」：纯前端偏好，只影响环的颜色和光晕，不影响压缩逻辑。
 *
 * 0 → 提醒线：浅绿渐变到红；提醒线 → 100%：继续加深红色，
 * 同时红色 box-shadow 从无到最大。
 */

import { useEffect, useState } from 'react';

export const COMPRESS_RING_STORAGE_KEY = 'turnpi-compress-ring';
export const COMPRESS_RING_EVENT = 'turnpi:compress-ring';
export const DEFAULT_COMPRESS_REMINDER = 30;

let memoryReminder = DEFAULT_COMPRESS_REMINDER;

function normalize(value: unknown): number {
	const n = Number(value);
	if (!Number.isFinite(n)) return DEFAULT_COMPRESS_REMINDER;
	return Math.min(100, Math.max(1, Math.round(n)));
}

export function readCompressReminder(): number {
	try {
		const raw = window.localStorage.getItem(COMPRESS_RING_STORAGE_KEY);
		if (raw != null) {
			memoryReminder = normalize(raw);
			return memoryReminder;
		}
	} catch {
		/* private mode / 无 localStorage */
	}
	return memoryReminder;
}

export function writeCompressReminder(value: number): number {
	const next = normalize(value);
	memoryReminder = next;
	try {
		window.localStorage.setItem(COMPRESS_RING_STORAGE_KEY, String(next));
	} catch {
		/* 只保留当前内存状态 */
	}
	window.dispatchEvent(new Event(COMPRESS_RING_EVENT));
	return next;
}

export function useCompressReminder(): number {
	const [reminder, setReminder] = useState<number>(readCompressReminder);

	useEffect(() => {
		const update = () => setReminder(readCompressReminder());
		const onStorage = (event: StorageEvent) => {
			if (event.key === COMPRESS_RING_STORAGE_KEY) update();
		};
		window.addEventListener('storage', onStorage);
		window.addEventListener(COMPRESS_RING_EVENT, update);
		return () => {
			window.removeEventListener('storage', onStorage);
			window.removeEventListener(COMPRESS_RING_EVENT, update);
		};
	}, []);

	return reminder;
}

export interface CompressRingVisual {
	/** 环的主色：0 → 提醒线由浅绿到红，超过提醒线继续加深红。 */
	color: string;
	/** 超过提醒线后出现的红色光晕；没超过时为 none。 */
	shadow: string;
	/** 0..1：超过提醒线后到 100% 的光晕强度。 */
	intensity: number;
}

/**
 * 环色规则：
 * - `p <= reminder`：色相 145° → 0°，但按 (1-ratio)^1.6 往橘黄压，
 *   半程就能到琥珀/橘黄，而不是卡在 70° 的浅黄；饱和度和明度同步加深；
 * - `p > reminder`：保持红色，继续提高饱和度、降低明度，光晕 2px → 14px。
 */
export function compressRingVisual(percent: number, reminder: number): CompressRingVisual {
	const line = normalize(reminder);
	const p = Math.max(0, Math.min(100, Number(percent) || 0));

	if (p <= line) {
		const ratio = line > 0 ? p / line : 1;
		const hue = 145 * (1 - ratio) ** 1.6;
		const saturation = 66 + 28 * ratio;
		const lightness = 57 - 9 * ratio;
		return {
			color: `hsl(${hue.toFixed(1)} ${saturation.toFixed(1)}% ${lightness.toFixed(1)}%)`,
			shadow: 'none',
			intensity: 0,
		};
	}

	const ratio = Math.min(1, (p - line) / Math.max(1, 100 - line));
	const saturation = 88 + 10 * ratio;
	const lightness = 52 - 16 * ratio;
	const spread = 2 + 12 * ratio;
	const alpha = 0.22 + 0.38 * ratio;
	return {
		color: `hsl(0 ${saturation.toFixed(1)}% ${lightness.toFixed(1)}%)`,
		shadow: `0 0 ${spread.toFixed(1)}px hsl(0 90% 55% / ${alpha.toFixed(2)})`,
		intensity: ratio,
	};
}
