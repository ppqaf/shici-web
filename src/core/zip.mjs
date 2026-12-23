// 零第三方依赖纯 JS 标准 ZIP 2.0 引擎（UTF-8 中文路径 + IEEE CRC-32 + STORE/DEFLATE 读取）
// 与原生 iOS Swift 版 PureZipArchive 100% 互通，支持 .pvault 亲友配方包与通用 .zip 备份

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function concatUint8Arrays(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * 将 [{ path: string, data: Uint8Array }] 打包为标准 ZIP 二进制（STORE 模式，零内存峰值，原图 100% 无损）
 */
export function createZipBytes(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let count = 0;

  for (const entry of entries) {
    const cleanPath = String(entry.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanPath) continue;
    const nameBytes = encoder.encode(cleanPath);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const checksum = crc32(data);
    const utf8Flag = 0x0800;

    // Local File Header (30 bytes)
    const lh = new Uint8Array(30);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, utf8Flag, true);
    lhv.setUint16(8, 0, true); // STORE
    lhv.setUint16(10, 0, true);
    lhv.setUint16(12, 0x5421, true);
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, data.length, true);
    lhv.setUint32(22, data.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lhv.setUint16(28, 0, true);

    localParts.push(lh, nameBytes, data);

    // Central Directory Header (46 bytes)
    const ch = new Uint8Array(46);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true);
    chv.setUint16(4, 20, true);
    chv.setUint16(6, 20, true);
    chv.setUint16(8, utf8Flag, true);
    chv.setUint16(10, 0, true);
    chv.setUint16(12, 0, true);
    chv.setUint16(14, 0x5421, true);
    chv.setUint32(16, checksum, true);
    chv.setUint32(20, data.length, true);
    chv.setUint32(24, data.length, true);
    chv.setUint16(28, nameBytes.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);

    centralParts.push(ch, nameBytes);
    offset += 30 + nameBytes.length + data.length;
    count += 1;
  }

  const centralBytes = concatUint8Arrays(centralParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, centralBytes.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return concatUint8Arrays([...localParts, centralBytes, eocd]);
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前环境不支持 DEFLATE 解压');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressed);
  writer.close();
  const reader = ds.readable.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return concatUint8Arrays(chunks);
}

/**
 * 读取并校验标准 ZIP / .pvault 文件（同时兼容 STORE 与 iOS Swift 版生成的 DEFLATE 条目）
 */
export async function readZipBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 22) throw new Error('无效的压缩包文件');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 回溯查找 EOCD 签名 0x06054b50
  const minSearch = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minSearch; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 或配方包格式');

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  let pos = cdOffset;
  const entries = [];

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('压缩包目录结构损坏');
    }
    const method = view.getUint16(pos + 10, true);
    const expectedCRC = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const path = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
    if (!path || path.endsWith('/')) continue;

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('压缩包局部文件头损坏');
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = bytes.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = new Uint8Array(rawPayload);
    } else if (method === 8) {
      data = await inflateRawBytes(rawPayload);
    } else {
      throw new Error(`不支持的压缩方式：${method}`);
    }

    if (crc32(data) !== expectedCRC) {
      throw new Error(`文件完整性校验失败：${path}`);
    }
    entries.push({ path, data });
  }

  return entries;
}
