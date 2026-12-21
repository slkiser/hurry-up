// A boot identity of the same form moved by ms, as a wall-clock correction (or a restart) moves a macOS kern.boottime or a
// Windows boot instant. A Linux boot_id is opaque: no correction moves it, so any change names another boot.
export function shiftedBoot(boot, ms) {
  const darwin = /^\{ sec = (\d+), usec = (\d+) \}/.exec(boot);
  if (darwin) return boot.replace(/^\{ sec = \d+/, `{ sec = ${Number(darwin[1]) + Math.trunc(ms / 1000)}`);
  if (/^\d{15,20}$/.test(boot)) return String(BigInt(boot) + BigInt(Math.trunc(ms)) * 10000n);
  return `${boot}-other`;
}
export const wallBoot = boot => /^\{ sec = \d/.test(boot) || /^\d{15,20}$/.test(boot);
