import type { SlackThreadKey } from "./client.js";

export interface Review extends SlackThreadKey {
  id: string;
  owner: string;
  user: string;
  issue: string;
  brief: string;
  decision?: string;
  sourceTs?: string;
  revisionTs?: string;
  until?: string;
}
