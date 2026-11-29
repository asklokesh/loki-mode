// Basic statistics over arrays of numbers.
export function mean(xs) {
  if (!Array.isArray(xs) || xs.length === 0) throw new TypeError("mean needs a non-empty array");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
