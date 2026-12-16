// Swornet's pixel cube, the logo's block drawn for the LCD, shared by the SWORN-01
// handheld and its small companion. Sprites: '*' hot, '#' lit, '+' dim, '.' off. 16x16.

export const PAL = { bg: '#1a1104', ghost: '#22170a', dim: '#7a5018', on: '#ffb648', hot: '#fff1d0' };

export const SPRITE = {
  // Before every block is checked the cube is unlit, with its face asleep.
  egg: [
    '......++++......',
    '....++++++++....',
    '..++++++++++++..',
    '++++++++++++++++',
    '++++++++++++++++',
    '++++++++++++++++',
    '++++++++++++++++',
    '++.+++++++++++++',
    '++.++.++++++++++',
    '+++++.++++++++++',
    '++++++++++++++++',
    '++..++++++++++++',
    '++++..++++++++++',
    '..++++++++++++..',
    '....++++++++....',
    '......++++......',
  ],
  body: [
    '......****......',
    '....********....',
    '..************..',
    '****************',
    '##************++',
    '####********++++',
    '######****+++##+',
    '##.#####++#+##++',
    '##.##.##++##+#++',
    '#####.##+##++##+',
    '########++#+##++',
    '##..####++##+#++',
    '####..##+##++#++',
    '..######++#+++..',
    '....####++++....',
    '......##++......',
  ],
};

// Face states are patches over rows of the body. The face is on the left side, the hash on the right.
export const FACE = {
  blink: { 7: '########++#+##++', 8: '##.#####++##+#++' },
  talk: { 10: '###.####++#+##++', 11: '###..###++##+#++', 12: '###..###+##++#++', 13: '..##.###++#+++..' },
  smile: { 9: '#.###.##+##++##+', 12: '####...#+##++#++' },
  up: { 6: '##.###****+++##+', 7: '##.##.##++#+##++', 8: '#####.##++##+#++', 9: '########+##++##+', 11: '###.####++##+#++', 12: '####.###+##++#++' },
};

// Draw a sprite on a 2D context at (x0, y0) with px-sized pixels.
export function drawSprite(ctx, rows, x0, y0, px, patch) {
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      let ch = row[x];
      if (patch && patch[y] && patch[y][x] && patch[y][x] !== ' ') ch = patch[y][x];
      if (ch === '.') continue;
      ctx.fillStyle = ch === '*' ? PAL.hot : ch === '#' ? PAL.on : PAL.dim;
      ctx.fillRect(x0 + x * px, y0 + y * px, px, px);
    }
  });
}
