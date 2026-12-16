/**
 * The boolean parsing MetaMCP uses for its env settings: 1/true/yes/y/on and 0/false/no/n/off,
 * case-insensitive and trimmed. Unset or anything else gives `def`.
 */
export function parseBool(value: string | undefined, def: boolean): boolean {
  if (value === undefined) return def;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(v)) return true;
  if (["0", "false", "no", "n", "off"].includes(v)) return false;
  return def;
}
