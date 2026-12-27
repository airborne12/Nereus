type Channel = 'upload' | 'cli' | 'http';
export function sampleId(channel: Channel, setupId: string, environment?: string): string;
export function orderSample(channel: Channel, setupId: string, environment?: string): {
  sessionId: string;
  serviceName: string;
  title: string;
  messages: Record<string, unknown>[];
};
