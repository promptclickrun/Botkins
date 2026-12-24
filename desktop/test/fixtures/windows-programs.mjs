// The smallest thing that reads as a Windows program: its headers, with or without the entry that
// says where its signature is.
export function program({ signed, bits = 64 }) {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  const optional = 0x80 + 24;
  bytes.writeUInt16LE(bits === 64 ? 0x20b : 0x10b, optional);
  // The certificate table is the fifth data directory: where it is, then how long.
  const entry = optional + (bits === 64 ? 112 : 96) + 4 * 8;
  if (signed) {
    bytes.writeUInt32LE(400, entry);
    bytes.writeUInt32LE(64, entry + 4);
  }
  return bytes;
}
