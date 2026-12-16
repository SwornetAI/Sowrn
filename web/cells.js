// Per-cell statistics of one weight piece, shared by the hero strip and the
// terrain view. A piece is split into COLS x ROWS_PER_BLOCK cells; each cell
// reports the mean |w| and the mean signed value of its int8 bytes.

const COLS = 176, ROWS_PER_BLOCK = 6;
const CELLS_PER_BLOCK = COLS * ROWS_PER_BLOCK;

export function cellStats(piece) {
  const i8 = new Int8Array(piece.buffer, piece.byteOffset, piece.length);
  const w = Math.max(1, Math.floor(i8.length / CELLS_PER_BLOCK));
  const mean = new Float32Array(CELLS_PER_BLOCK), signed = new Float32Array(CELLS_PER_BLOCK);
  for (let k = 0; k < CELLS_PER_BLOCK; k++) {
    let s = 0, g = 0;
    for (let j = 0; j < w; j++) { const v = i8[k * w + j] ?? 0; s += Math.abs(v); g += v; }
    mean[k] = s / w; signed[k] = g / w;
  }
  return { mean, signed, window: w };
}
