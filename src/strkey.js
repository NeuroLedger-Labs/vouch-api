// Stellar strkey (G… accounts, C… contracts): encode, decode and validate. No dependencies.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const VERSION = { account: 6 << 3, contract: 2 << 3 };

export function crc16(buf) {
  let crc = 0;
  for (const b of buf) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
    val &= (1 << bits) - 1;
  }
  if (bits) out += B32[(val << (5 - bits)) & 31];
  return out;
}

function b32decode(s) {
  let bits = 0, val = 0; const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch); if (i < 0) return null;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; val &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}

export function encode(version, payload32) {
  const data = Buffer.concat([Buffer.from([version]), payload32]);
  const c = crc16(data);
  return b32encode(Buffer.concat([data, Buffer.from([c & 0xff, c >> 8])]));
}

/** Returns { type: 'account'|'contract', raw: Buffer(32) } or null if invalid (bad length, charset, checksum, version). */
export function decode(s) {
  if (typeof s !== 'string' || s.length !== 56) return null;
  const buf = b32decode(s);
  if (!buf || buf.length !== 35) return null;
  const data = buf.subarray(0, 33), crc = buf.readUInt16LE(33);
  if (crc16(data) !== crc) return null;
  const type = data[0] === VERSION.account ? 'account' : data[0] === VERSION.contract ? 'contract' : null;
  return type ? { type, raw: Buffer.from(data.subarray(1)) } : null;
}

export const isAccount = (s) => decode(s)?.type === 'account';
export const isContract = (s) => decode(s)?.type === 'contract';
