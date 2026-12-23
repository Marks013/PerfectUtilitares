// QR Model 2, byte mode, error correction M. Versions 1–6 fit up to 106 bytes.
const versions = [
  { dataPerBlock: 16, blocks: 1, correction: 10 },
  { dataPerBlock: 28, blocks: 1, correction: 16 },
  { dataPerBlock: 44, blocks: 1, correction: 26 },
  { dataPerBlock: 32, blocks: 2, correction: 18 },
  { dataPerBlock: 43, blocks: 2, correction: 24 },
  { dataPerBlock: 27, blocks: 4, correction: 16 },
];

function multiply(a: number, b: number) {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    if ((b >>> bit) & 1) product ^= a;
  }
  return product;
}

function correctionWords(data: number[], degree: number) {
  // Multiply by (x + αⁱ) for each root, then divide the shifted message by the generator.
  let generator = [1];
  let root = 1;
  for (let index = 0; index < degree; index++) {
    const coefficients = [...generator, 0];
    generator.forEach((coefficient, position) => {
      coefficients[position + 1] ^= multiply(coefficient, root);
    });
    generator = coefficients;
    root = multiply(root, 2);
  }
  const remainder = [...data, ...new Array<number>(degree).fill(0)];
  for (let index = 0; index < data.length; index++) {
    const factor = remainder[index];
    generator.forEach((coefficient, position) => {
      remainder[index + position] ^= multiply(coefficient, factor);
    });
  }
  return remainder.slice(data.length);
}

function codewords(bytes: Uint8Array, capacity: (typeof versions)[number]) {
  const { dataPerBlock, blocks, correction } = capacity;
  const dataCount = dataPerBlock * blocks;
  // The byte-mode indicator and 8-bit length leave the stream half a byte out of alignment.
  // The last nibble is the four-bit terminator, including at maximum capacity.
  const data = [0x40 | (bytes.length >>> 4)];
  let low = bytes.length & 0xf;
  for (const byte of bytes) {
    data.push((low << 4) | (byte >>> 4));
    low = byte & 0xf;
  }
  data.push(low << 4);
  for (let pad = 0; data.length < dataCount; pad++) {
    data.push(pad % 2 === 0 ? 0xec : 0x11);
  }
  const dataBlocks = Array.from({ length: blocks }, (_, index) => data.slice(index * dataPerBlock, (index + 1) * dataPerBlock));
  const errorBlocks = dataBlocks.map(block => correctionWords(block, correction));
  return [
    ...dataBlocks[0].flatMap((_, index) => dataBlocks.map(block => block[index])),
    ...errorBlocks[0].flatMap((_, index) => errorBlocks.map(block => block[index])),
  ];
}

const masks = [
  (x: number, y: number) => (x + y) % 2 === 0,
  (_x: number, y: number) => y % 2 === 0,
  (x: number) => x % 3 === 0,
  (x: number, y: number) => (x + y) % 3 === 0,
  (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function drawFormat(matrix: (boolean | null)[][], mask: number) {
  const size = matrix.length;
  let remainder = mask;
  for (let index = 0; index < 10; index++) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  const bits = ((mask << 10) | remainder) ^ 0x5412;
  const bit = (index: number) => ((bits >>> index) & 1) !== 0;
  for (let index = 0; index < 8; index++) {
    matrix[index < 6 ? index : index + 1][8] = bit(index);
    matrix[8][size - 1 - index] = bit(index);
  }
  for (let index = 8; index < 15; index++) {
    matrix[8][index === 8 ? 7 : 14 - index] = bit(index);
    matrix[size - 15 + index][8] = bit(index);
  }
  matrix[size - 8][8] = true;
}

function penalty(matrix: boolean[][]) {
  const size = matrix.length;
  const lines = [...matrix, ...matrix[0].map((_, column) => matrix.map(row => row[column]))];
  let score = 0;
  let dark = 0;
  for (const line of lines) {
    let run = 0;
    let last: boolean | undefined;
    let pattern = 0;
    line.forEach((module, index) => {
      run = module === last ? run + 1 : 1;
      if (run >= 5) score += run === 5 ? 3 : 1;
      last = module;
      pattern = ((pattern << 1) | Number(module)) & 0x7ff;
      if (index >= 10 && (pattern === 0x05d || pattern === 0x5d0)) score += 40;
    });
  }
  matrix.forEach((row, y) => {
    row.forEach((module, x) => {
      dark += Number(module);
      if (y > 0 && x > 0 && module === row[x - 1] && module === matrix[y - 1][x] && module === matrix[y - 1][x - 1]) {
        score += 3;
      }
    });
  });
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

export function invitationQrMatrix(link: string): boolean[][] | null {
  // Short URLs use an ASCII origin and opaque ASCII code.
  if (!link || /[^!-~]/.test(link)) return null;
  const bytes = new TextEncoder().encode(link);
  const versionIndex = versions.findIndex(({ dataPerBlock, blocks }) => bytes.length + 2 <= dataPerBlock * blocks);
  if (versionIndex === -1) return null;
  const size = 21 + versionIndex * 4;
  const cells = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  for (let index = 0; index < size; index++) {
    const dark = index % 2 === 0;
    cells[6][index] = dark;
    cells[index][6] = dark;
  }
  for (const [centerX, centerY] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = centerX + dx;
        const y = centerY + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        cells[y][x] = distance !== 2 && distance !== 4;
      }
    }
  }
  if (versionIndex > 0) {
    const center = size - 7;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        cells[center + dy][center + dx] = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
      }
    }
  }
  drawFormat(cells, 0);

  const words = codewords(bytes, versions[versionIndex]);
  const data = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  let bitIndex = 0;
  let upwards = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let offset = 0; offset < size; offset++) {
      const y = upwards ? size - 1 - offset : offset;
      for (const x of [right, right - 1]) {
        if (cells[y][x] !== null) continue;
        const word = words[bitIndex >>> 3] ?? 0;
        data[y][x] = ((word >>> (7 - (bitIndex & 7))) & 1) !== 0;
        bitIndex++;
      }
    }
    upwards = !upwards;
  }

  let best = data;
  let bestPenalty = Infinity;
  masks.forEach((mask, index) => {
    const matrix = cells.map((row, y) => row.map((module, x) => module ?? data[y][x] !== mask(x, y)));
    drawFormat(matrix, index);
    const score = penalty(matrix);
    if (score < bestPenalty) {
      best = matrix;
      bestPenalty = score;
    }
  });
  return best;
}

export function invitationQrGraphic(link: string) {
  const matrix = invitationQrMatrix(link);
  if (!matrix) return null;

  // The four-module white border is part of the graphic and survives printing.
  const size = matrix.length + 8;
  const path = matrix.flatMap((row, y) => row.flatMap((module, x) => (module ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size * 16}" height="${size * 16}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
  return { size, path, downloadUrl: `data:image/svg+xml,${encodeURIComponent(svg)}` };
}
