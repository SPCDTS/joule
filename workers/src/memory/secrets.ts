import { containsSecret, redactInPlace } from "../shared/redact";

export { containsSecret };
export function redactSecrets(text: string): string {
  return redactInPlace(text).text;
}
