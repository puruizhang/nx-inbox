export type QrEccLevel = "L" | "M";

export type QrMatrix = boolean[][];

export type QrSvgOptions = {
  ecc?: QrEccLevel;
  quietZone?: number;
  size?: number;
  darkColor?: string;
  lightColor?: string;
};

type VersionSpec = {
  version: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
};

const ECC_L_SPECS: readonly VersionSpec[] = [
  { version: 1, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0 },
  { version: 2, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0 },
  { version: 3, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0 },
  { version: 4, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0 },
  { version: 5, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0 },
  { version: 6, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0 },
  { version: 7, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0 },
  { version: 8, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0 },
  { version: 9, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0 },
  { version: 10, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69 },
  { version: 11, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0 },
  { version: 12, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93 },
];

const ECC_M_SPECS: readonly VersionSpec[] = [
  { version: 1, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 },
  { version: 2, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 },
  { version: 3, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 },
  { version: 4, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0 },
  { version: 5, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0 },
  { version: 6, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0 },
  { version: 7, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0 },
  { version: 8, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39 },
  { version: 9, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37 },
  { version: 10, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44 },
  { version: 11, ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51 },
  { version: 12, ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37 },
];

const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(data.length + ecCount);
  rem.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const factor = rem[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      rem[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return rem.slice(data.length);
}

function totalDataCodewords(spec: VersionSpec): number {
  return spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
}

function selectSpec(byteLength: number, ecc: QrEccLevel): VersionSpec {
  const specs = ecc === "L" ? ECC_L_SPECS : ECC_M_SPECS;
  for (const spec of specs) {
    const countBits = spec.version >= 10 ? 16 : 8;
    const capacityBits = totalDataCodewords(spec) * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= capacityBits) return spec;
  }
  throw new RangeError(`QR payload exceeds supported Version 1-12 (${ecc}) capacity (${byteLength} bytes)`);
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalData = totalDataCodewords(spec);
  const capacityBits = totalData * 8;
  const countBits = spec.version >= 10 ? 16 : 8;
  const bits: number[] = [];

  const pushBits = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const byte of bytes) {
    pushBits(byte, 8);
  }

  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalData);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bits[i + b];
    }
    data[idx++] = val;
  }
  let padToggle = 0;
  while (idx < totalData) {
    data[idx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const block = data.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const block = data.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  const totalBytes = totalData + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const output = new Uint8Array(totalBytes);
  let outIdx = 0;

  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) output[outIdx++] = block[col];
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (const ec of ecBlocks) {
      output[outIdx++] = ec[col];
    }
  }

  return output;
}

function createBoolGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function cloneGrid(grid: readonly (readonly boolean[])[]): boolean[][] {
  return grid.map((row) => [...row]);
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
) {
  modules[row][col] = dark;
  isFunction[row][col] = true;
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  topRow: number,
  leftCol: number,
) {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr += 1) {
    const r = topRow + dr;
    if (r < 0 || r >= size) continue;
    for (let dc = -1; dc <= 7; dc += 1) {
      const c = leftCol + dc;
      if (c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      const dark = inOuter && (dist === 0 || dist === 1 || dist === 3);
      setFunctionModule(modules, isFunction, r, c, dark);
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunctionModule(modules, isFunction, centerRow + dr, centerCol + dc, dist !== 1);
    }
  }
}

function bchRemainder(value: number, poly: number, polyDegree: number): number {
  let rem = value;
  const topBit = 1 << polyDegree;
  for (let shift = 17; shift >= 0; shift -= 1) {
    if (rem & (topBit << shift)) {
      rem ^= poly << shift;
    }
  }
  return rem;
}

function drawVersionInfo(modules: boolean[][], isFunction: boolean[][], version: number) {
  if (version < 7) return;
  const size = modules.length;
  const shifted = version << 12;
  const bits = shifted | bchRemainder(shifted, 0x1f25, 12);
  for (let k = 0; k < 18; k += 1) {
    const dark = ((bits >>> k) & 1) === 1;
    const a = size - 11 + (k % 3);
    const b = Math.floor(k / 3);
    setFunctionModule(modules, isFunction, a, b, dark);
    setFunctionModule(modules, isFunction, b, a, dark);
  }
}

function drawFormatInfo(
  modules: boolean[][],
  isFunction: boolean[][],
  ecc: QrEccLevel,
  mask: number,
) {
  const size = modules.length;
  const eccBits = ecc === "L" ? 0b01 : 0b00;
  const data = (eccBits << 3) | mask;
  const shifted = data << 10;
  const format = (shifted | bchRemainder(shifted, 0x537, 10)) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, 8, i, ((format >>> (14 - i)) & 1) === 1);
  }
  setFunctionModule(modules, isFunction, 8, 7, ((format >>> 8) & 1) === 1);
  setFunctionModule(modules, isFunction, 8, 8, ((format >>> 7) & 1) === 1);
  setFunctionModule(modules, isFunction, 7, 8, ((format >>> 6) & 1) === 1);
  for (let i = 9; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 14 - i, 8, ((format >>> (14 - i)) & 1) === 1);
  }

  for (let i = 0; i < 7; i += 1) {
    setFunctionModule(modules, isFunction, size - 1 - i, 8, ((format >>> (14 - i)) & 1) === 1);
  }
  for (let i = 7; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 15 + i, ((format >>> (14 - i)) & 1) === 1);
  }
}

function placeCodewords(
  modules: boolean[][],
  isFunction: readonly (readonly boolean[])[],
  codewords: Uint8Array,
) {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let dir = -1;
  let row = size - 1;
  let right = size - 1;

  while (right > 0) {
    if (right === 6) right -= 1;
    while (row >= 0 && row < size) {
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const col = right - colOffset;
        if (!isFunction[row][col]) {
          let dark = false;
          if (bitIdx < totalBits) {
            const byte = codewords[bitIdx >>> 3];
            dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx += 1;
          }
          modules[row][col] = dark;
        }
      }
      row += dir;
    }
    dir = -dir;
    row += dir;
    right -= 2;
  }
}

function maskMatches(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function applyMask(
  modules: boolean[][],
  isFunction: readonly (readonly boolean[])[],
  mask: number,
) {
  const size = modules.length;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r][c] && maskMatches(mask, r, c)) {
        modules[r][c] = !modules[r][c];
      }
    }
  }
}

function countFinderPenaltyInLine(line: readonly boolean[]): number {
  let hits = 0;
  const len = line.length;
  for (let i = 0; i <= len - 11; i += 1) {
    const fwd =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    const rev =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (fwd || rev) hits += 1;
  }
  return hits * 40;
}

function penaltyScore(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let score = 0;

  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    score += countFinderPenaltyInLine(modules[r]);
  }

  const colLine = new Array<boolean>(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) colLine[r] = modules[r][c];
    let runColor = colLine[0];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (colLine[r] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = colLine[r];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    score += countFinderPenaltyInLine(colLine);
  }

  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (
        modules[r][c + 1] === color &&
        modules[r + 1][c] === color &&
        modules[r + 1][c + 1] === color
      ) {
        score += 3;
      }
    }
  }

  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const percent = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

export function encodeQrMatrix(text: string, ecc: QrEccLevel = "M"): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectSpec(bytes.length, ecc);
  const size = 17 + 4 * spec.version;
  const modules = createBoolGrid(size);
  const isFunction = createBoolGrid(size);

  drawFinderPattern(modules, isFunction, 0, 0);
  drawFinderPattern(modules, isFunction, 0, size - 7);
  drawFinderPattern(modules, isFunction, size - 7, 0);

  const align = ALIGNMENT_POSITIONS[spec.version];
  for (const r of align) {
    for (const c of align) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) {
        continue;
      }
      drawAlignmentPattern(modules, isFunction, r, c);
    }
  }

  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunctionModule(modules, isFunction, 6, i, dark);
    setFunctionModule(modules, isFunction, i, 6, dark);
  }

  setFunctionModule(modules, isFunction, size - 8, 8, true);
  drawFormatInfo(modules, isFunction, ecc, 0);
  drawVersionInfo(modules, isFunction, spec.version);

  const codewords = encodeCodewords(bytes, spec);
  placeCodewords(modules, isFunction, codewords);

  let bestMatrix = modules;
  let bestScore = Infinity;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = cloneGrid(modules);
    const fnGrid = cloneGrid(isFunction);
    applyMask(candidate, fnGrid, mask);
    drawFormatInfo(candidate, fnGrid, ecc, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = candidate;
    }
  }

  return bestMatrix;
}

export function qrMatrixToSvg(matrix: QrMatrix, options: QrSvgOptions = {}): string {
  const quietZone = Math.max(0, Math.floor(options.quietZone ?? 4));
  const moduleCount = matrix.length;
  const viewSize = moduleCount + quietZone * 2;
  const px = options.size ?? 220;
  const darkColor = options.darkColor ?? "#000000";
  const lightColor = options.lightColor ?? "#ffffff";

  const paths: string[] = [];
  for (let r = 0; r < moduleCount; r += 1) {
    const row = matrix[r];
    let c = 0;
    while (c < moduleCount) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < moduleCount && row[c]) c += 1;
      const runWidth = c - start;
      paths.push(`M${start + quietZone} ${r + quietZone}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${px}" height="${px}" role="img" aria-label="配对二维码" shape-rendering="crispEdges">`,
    `<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}" />`,
    `<path d="${paths.join("")}" fill="${darkColor}" />`,
    `</svg>`,
  ].join("");
}

export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const matrix = encodeQrMatrix(text, options.ecc ?? "M");
  return qrMatrixToSvg(matrix, options);
}
