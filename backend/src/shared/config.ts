export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env ${name}`);
  return v;
}
export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined ? fallback : parseInt(v, 10);
}
