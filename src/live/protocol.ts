export const LIVE_PROTOCOL = 1;

export interface LiveRevision {
  id: string;
  entries: Record<string, string>;
  buildMs: number;
}

export interface LiveState {
  protocol: typeof LIVE_PROTOCOL;
  revision: LiveRevision | null;
  history: string[];
  error: string | null;
  notice: string | null;
}
