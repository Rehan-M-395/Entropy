export const IMAGE_MAX_BYTES: number;
export const IMAGE_MAX_TOTAL_BYTES: number;
export const IMAGE_MAX_COUNT: number;
export const IMAGE_TYPES: ReadonlySet<string>;
export function detectImageType(file: File): Promise<string>;
export function imageFingerprint(file: File): string;
export function clipboardImageFiles(items: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>): File[];
export function droppedImageFiles(files: ArrayLike<File>): File[];
export function imageFileProblem(file: File, options?: { count?: number; totalBytes?: number; duplicate?: boolean }): string | null;
