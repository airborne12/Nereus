export function redactSecrets(input: string): { text: string; count: number };
export function redactTranscript(input: string): { text: string; count: number };
export function redactValue<T>(input: T): { value: T; count: number };
