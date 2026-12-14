/** Only ordered versions can establish an update; an opaque/different label alone cannot. */
export function isNewerCatalogVersion(remote: string | null | undefined, installed: string | null | undefined): boolean {
  const next = remote?.trim();
  const current = installed?.trim();
  if (!next || !current || next === current) return false;
  const pattern = /^v?(\d+(?:\.\d+)*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z.-]+)?$/i;
  const a = pattern.exec(next);
  const b = pattern.exec(current);
  if (a && b) {
    const majorA = a[1]!.split(".").map(BigInt);
    const majorB = b[1]!.split(".").map(BigInt);
    for (let i = 0; i < Math.max(majorA.length, majorB.length); i++) {
      const diff = (majorA[i] ?? 0n) - (majorB[i] ?? 0n);
      if (diff !== 0n) return diff > 0n;
    }
    if (!a[2] || !b[2]) return Boolean(b[2] && !a[2]);
    const preA = a[2].split(".");
    const preB = b[2].split(".");
    for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
      const left = preA[i]; const right = preB[i];
      if (left === undefined || right === undefined) return right === undefined && left !== undefined;
      if (left === right) continue;
      const leftNumber = /^\d+$/.test(left); const rightNumber = /^\d+$/.test(right);
      if (leftNumber && rightNumber) {
        if (BigInt(left) === BigInt(right)) continue;
        return BigInt(left) > BigInt(right);
      }
      if (leftNumber !== rightNumber) return !leftNumber;
      return left > right;
    }
    return false;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(next) && /^\d{4}-\d{2}-\d{2}T/.test(current)) {
    const remoteTime = Date.parse(next); const localTime = Date.parse(current);
    return Number.isFinite(remoteTime) && Number.isFinite(localTime) && remoteTime > localTime;
  }
  return false;
}
